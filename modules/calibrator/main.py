#!/usr/bin/env python3
"""
SleepyPod calibrator module.

Runs sensor calibration either on a daily schedule or on-demand (triggered
by the iOS app via tRPC → trigger file IPC). Computes baselines for:
  - Capacitance sensors (per-channel mean+std for presence detection) —
    manual requests only; see SCHEDULED_SENSOR_TYPES
  - Piezo sensors (noise floor RMS for presence threshold)
  - Temperature sensors (per-thermistor offsets vs ambient reference)

Writes results to calibration_profiles and calibration_runs tables in
biometrics.db. Processing modules (piezo-processor, sleep-detector,
environment-monitor) read these profiles to apply calibrated thresholds.

See docs/adr/0014-sensor-calibration.md for architecture rationale.
"""

import os
import sys
import time
import signal
import logging
import sqlite3
import threading
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from common.calibration import (
    CalibrationStore, CalibrationWatcher,
    CapCalibrator, CapSense2Calibrator, PiezoCalibrator, TempCalibrator,
)
from common.cbor_raw import read_raw_record
from common.dialect import log_capsense_status_once
from common.nats_follower import NatsFollowerError, NatsRecordBuffer, wait_for_nats
import cbor2

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

RAW_DATA_DIR = Path(os.environ.get("RAW_DATA_DIR", "/persistent"))
BIOMETRICS_DB = Path(os.environ.get(
    "BIOMETRICS_DATABASE_URL",
    "file:/persistent/sleepypod-data/biometrics.db",
).replace("file:", ""))
DAILY_HOUR = int(os.environ.get("CALIBRATION_HOUR", "6"))  # 06:00 UTC

CAL_SIDES = ("left", "right")
CAL_SENSOR_TYPES = ("capacitance", "piezo", "temperature")
# Sensor types calibrated without a user asking (startup, retry, daily,
# pre-prime). Capacitance is excluded: the sleep-detector keeps a
# self-adjusting empty-bed baseline, and a scheduled snapshot kept capturing
# a sleeper as "empty" (the fixed-UTC-hour fallback can land mid-night),
# making the empty bed read occupied all day. A manual recalibration still runs it, and the
# sleep-detector adopts the result.
SCHEDULED_SENSOR_TYPES = ("piezo", "temperature")
# How often to re-attempt still-missing/failed profiles. On a NATS-only pod
# the live buffer starts empty, so the first capacitance/piezo attempt fails
# ("No capSense records available"); it must retry as samples accrue rather
# than persist that one-shot failure until the next process restart.
CAL_RETRY_INTERVAL_S = 60
# A manual capacitance recalibration uses only readings taken after it was
# requested: older ones may show the bed before a fill or with someone in it.
# It waits for a full calibrator window of them (about 2.5 min of capSense2,
# 5 min of capSense) and gives up if they have not arrived in time.
MANUAL_CAP_MIN_SAMPLES = max(CapSense2Calibrator.MIN_WINDOW_SAMPLES,
                             CapCalibrator.MIN_WINDOW_S)
MANUAL_CAP_DEADLINE_S = 10 * 60

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [calibrator] %(levelname)s %(message)s",
    datefmt="%Y-%m-%dT%H:%M:%S",
)
from common.recording_policy import install_logging_policy
install_logging_policy()
log = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Shutdown
# ---------------------------------------------------------------------------

_shutdown = threading.Event()


def _on_signal(signum, _frame):
    log.info("Received signal %d, shutting down...", signum)
    _shutdown.set()


signal.signal(signal.SIGTERM, _on_signal)
signal.signal(signal.SIGINT, _on_signal)

# ---------------------------------------------------------------------------
# RAW data loading
# ---------------------------------------------------------------------------


def records_between(records: dict, since: float, until: float) -> dict:
    return {rtype: [r for r in items if since <= float(r.get("ts", 0)) <= until]
            for rtype, items in records.items()}


def load_recent_records(hours: int = 6, buffer=None, since=None, until=None) -> dict:
    """Load recent CBOR records for calibration.

    On a NATS-only pod (``buffer`` is a live ``NatsRecordBuffer``) there are no
    ``.RAW`` files to scan and core NATS has no backfill, so we return a
    snapshot of the bounded live buffer instead. Otherwise we scan ``.RAW``
    files (sorted newest first), stopping when records are older than the
    cutoff. Does NOT use RawFileFollower (which tails live data and would
    hang/spin on stale files).

    ``since`` and ``until`` (given together) limit the records to that span.
    """
    if buffer is not None:
        snap = buffer.snapshot()
        records = {"capSense": [], "capSense2": [], "piezo-dual": [], "bedTemp": [], "bedTemp2": []}
        for rtype in records:
            records[rtype] = list(snap.get(rtype, []))
        return records if since is None else records_between(records, since, until)

    cutoff = time.time() - hours * 3600
    if since is not None:
        cutoff = max(cutoff, since)
    records: dict = {"capSense": [], "capSense2": [], "piezo-dual": [], "bedTemp": [], "bedTemp2": []}

    # Find all RAW files, newest first
    raw_files = sorted(RAW_DATA_DIR.glob("*.RAW"), key=lambda p: p.stat().st_mtime, reverse=True)
    if not raw_files:
        return records

    for raw_path in raw_files:
        if _shutdown.is_set():
            break
        # Skip files older than our window (mtime is a rough filter)
        if raw_path.stat().st_mtime < cutoff - 3600:
            break

        try:
            with open(raw_path, "rb") as f:
                while not _shutdown.is_set():
                    try:
                        data_bytes = read_raw_record(f)
                        if data_bytes is None:
                            continue
                        inner = cbor2.loads(data_bytes)
                        ts = float(inner.get("ts", 0))
                        if ts < cutoff:
                            continue
                        rtype = inner.get("type", "")
                        if isinstance(rtype, str) and rtype in records:
                            records[rtype].append(inner)
                    except EOFError:
                        break
                    except (ValueError, cbor2.CBORDecodeError) as e:
                        log.debug("Skipping corrupt record in %s: %s", raw_path.name, e)
                        continue
        except OSError as e:
            log.warning("Failed to read %s: %s", raw_path.name, e)

    return records if since is None else records_between(records, since, until)


# ---------------------------------------------------------------------------
# Calibration runner
# ---------------------------------------------------------------------------


def run_calibration(store: CalibrationStore, side: str, sensor_type: str,
                    triggered_by: str, buffer=None, records=None) -> bool:
    """Run calibration for a specific sensor type and side.

    ``buffer`` (a live ``NatsRecordBuffer``) selects the NATS record source on
    new-firmware pods; None keeps the ``.RAW`` scan path.
    """
    log.info("Starting %s calibration for %s (triggered: %s)",
             sensor_type, side, triggered_by)

    store.mark_running(side, sensor_type)
    start_ms = int(time.time() * 1000)

    try:
        if sensor_type == "capacitance":
            if records is None:
                records = load_recent_records(hours=6, buffer=buffer)
            # Record (do not gate on) new-firmware capSense per-side status —
            # the future quiet-window suppression gate needs this evidence.
            for rec in records["capSense"]:
                log_capsense_status_once(rec, "calibrator")
            # Auto-detect hardware: prefer capSense2 (Pod 5) over capSense (Pod 3)
            if records["capSense2"]:
                calibrator = CapSense2Calibrator()
                result = calibrator.calibrate(records["capSense2"], side)
            else:
                calibrator = CapCalibrator()
                result = calibrator.calibrate(records["capSense"], side)

        elif sensor_type == "piezo":
            records = load_recent_records(hours=6, buffer=buffer)
            calibrator = PiezoCalibrator()
            result = calibrator.calibrate(records["piezo-dual"], side)

        elif sensor_type == "temperature":
            db_conn = sqlite3.connect(str(BIOMETRICS_DB), timeout=5.0)
            db_conn.row_factory = sqlite3.Row
            try:
                calibrator = TempCalibrator()
                result = calibrator.calibrate(db_conn, side)
            finally:
                db_conn.close()
        else:
            raise ValueError(f"Unknown sensor type: {sensor_type}")

        duration_ms = int(time.time() * 1000) - start_ms

        store.upsert_profile(
            side, sensor_type, result.params, result.quality_score,
            result.window_start, result.window_end, result.samples_used,
        )
        store.record_run(
            side, sensor_type, "completed", result.params,
            result.quality_score, result.window_start, result.window_end,
            result.samples_used, duration_ms, triggered_by,
        )

        log.info("✓ %s/%s calibration complete (quality=%.2f, samples=%d, %dms)",
                 side, sensor_type, result.quality_score, result.samples_used, duration_ms)
        return True

    except Exception as e:
        duration_ms = int(time.time() * 1000) - start_ms
        store.mark_failed(side, sensor_type, str(e))
        store.record_run(
            side, sensor_type, "failed", None, None,
            0, 0, 0, duration_ms, triggered_by, str(e),
        )
        log.warning("✗ %s/%s calibration failed: %s", side, sensor_type, e)
        return False


def compute_pending(store: CalibrationStore, now: float) -> set:
    """Return the set of (side, sensor_type) whose profile is missing or
    expired and therefore still needs (re)calibration."""
    pending = set()
    for side in CAL_SIDES:
        for sensor_type in SCHEDULED_SENSOR_TYPES:
            profile = store.get_active(side, sensor_type)
            needs = profile is None
            if profile and profile.get("expires_at"):
                needs = profile["expires_at"] < now
            if needs:
                pending.add((side, sensor_type))
    return pending


def run_pending_calibrations(store: CalibrationStore, now: float,
                             triggered_by: str, buffer=None) -> set:
    """Attempt every missing/expired profile once, then report what remains.

    A failed attempt (e.g. an empty live buffer right after boot) leaves the
    profile missing, so it stays in the returned set and the caller retries it
    on the next tick — the one-shot startup failure never persists until the
    next process restart.
    """
    pending = compute_pending(store, now)
    for side, sensor_type in sorted(pending):
        run_calibration(store, side, sensor_type, triggered_by, buffer=buffer)
    return compute_pending(store, time.time())


def count_capacitance_samples(records: dict, side: str) -> int:
    """Readings the capacitance calibrator would use for this side."""
    if records["capSense2"]:
        return sum(1 for r in records["capSense2"]
                   if len((r.get(side) or {}).get("values") or []) >= 6)
    return sum(1 for r in records["capSense"] if r.get(side))


def run_waiting_recalibrations(store: CalibrationStore, waiting: dict,
                               now: float, buffer=None) -> None:
    """Run each manual capacitance recalibration whose readings have arrived.

    ``waiting`` maps side to request time; finished sides are removed.
    """
    for side, requested_at in list(waiting.items()):
        deadline = requested_at + MANUAL_CAP_DEADLINE_S
        records = load_recent_records(buffer=buffer, since=requested_at,
                                      until=deadline)
        samples = count_capacitance_samples(records, side)
        if samples >= MANUAL_CAP_MIN_SAMPLES:
            run_calibration(store, side, "capacitance", "manual",
                            records=records)
        elif now < deadline:
            continue
        else:
            error = (f"Not enough readings after the request ({samples} of "
                     f"{MANUAL_CAP_MIN_SAMPLES}). Recalibrate again with the "
                     "bed empty.")
            store.mark_failed(side, "capacitance", error)
            store.record_run(side, "capacitance", "failed", None, None,
                             0, 0, samples, 0, "manual", error)
            log.warning("✗ %s/capacitance calibration failed: %s", side, error)
        del waiting[side]


def handle_trigger(store: CalibrationStore, trigger: dict, waiting: dict,
                   buffer=None) -> None:
    """Act on one trigger file. A manual capacitance request only joins
    ``waiting``; everything else runs straight away."""
    t_side = trigger.get("side", "all")
    sides = CAL_SIDES if t_side == "all" else (t_side,)
    source = "scheduled" if trigger.get("source") == "scheduled" else "manual"

    for side in sides:
        for sensor_type in trigger_sensor_types(trigger):
            if sensor_type == "capacitance":
                requested_at = int(trigger.get("ts") or time.time())
                waiting[side] = requested_at
                store.mark_pending(side, sensor_type, requested_at)
                log.info("Recalibration of %s capacitance requested; keep the "
                         "bed empty while readings are collected", side)
            else:
                run_calibration(store, side, sensor_type, triggered_by=source,
                                buffer=buffer)


def trigger_sensor_types(trigger: dict) -> tuple:
    """Sensor types a trigger file asks for. Triggers the scheduler writes
    (source "scheduled", e.g. pre-prime) never recalibrate capacitance."""
    t_type = trigger.get("sensor_type", "all")
    types = CAL_SENSOR_TYPES if t_type == "all" else (t_type,)
    if trigger.get("source") == "scheduled":
        types = tuple(t for t in types if t in SCHEDULED_SENSOR_TYPES)
    return types


def should_run_daily(store: CalibrationStore, now: float, last_run: float) -> bool:
    """Fallback daily calibration if scheduler trigger didn't fire.

    The primary trigger is the jobManager's pre-prime-calibration job
    (30min before pod priming). This fallback only fires if no calibration
    has run in the last 25 hours — covers the case where priming is disabled.

    Gated on PERSISTED profile age, not just the in-memory last_run:
    last_run starts at 0 on every process start, so without the persisted
    check every restart re-ran a full recalibration. Also restricted to the
    DAILY_HOUR UTC window so the fallback fires at the configured quiet hour
    instead of whenever the process happens to (re)start.
    """
    if now - last_run < 25 * 3600:
        return False
    if time.gmtime(now).tm_hour != DAILY_HOUR:
        return False
    for side in CAL_SIDES:
        for sensor_type in SCHEDULED_SENSOR_TYPES:
            age = store.get_profile_age_hours(side, sensor_type)
            if age is None or age >= 25:
                return True
    return False


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def main() -> None:
    log.info("Starting calibrator (db=%s, raw=%s)", BIOMETRICS_DB, RAW_DATA_DIR)

    store = CalibrationStore(BIOMETRICS_DB)
    watcher = CalibrationWatcher()

    # Select the record source once at startup (no mid-flight switching). On a
    # new-firmware pod NATS is reachable, so start a bounded live collector the
    # batch calibrators read from; otherwise stay on the .RAW scan path.
    nats_buffer = None
    if wait_for_nats(_shutdown):
        log.info("NATS reachable — collecting live sensor records for calibration")
        nats_buffer = NatsRecordBuffer(_shutdown)
        nats_buffer.start()
    else:
        log.info("NATS not reachable — calibrating from .RAW scans (%s)", RAW_DATA_DIR)

    # Attempt startup calibration for missing/expired profiles. `remaining` is
    # what still needs a profile; on a fresh NATS buffer that is everything,
    # and the retry loop below fills them in as samples accrue.
    now = time.time()
    remaining = run_pending_calibrations(store, now, "startup", buffer=nats_buffer)
    last_retry = time.time()
    daily_last_run = 0.0
    # Manual capacitance requests still collecting readings, including any a
    # restart interrupted.
    waiting = {side: since for side in CAL_SIDES
               if (since := store.pending_since(side, "capacitance")) is not None}

    try:
        while not _shutdown.is_set():
            # A dead NATS collector must not leave us calibrating a stale
            # buffer forever — exit so systemd restarts and re-probes.
            if nats_buffer is not None:
                nats_buffer.raise_if_fatal()

            # Check on-demand trigger
            trigger = watcher.check_trigger()
            if trigger:
                handle_trigger(store, trigger, waiting, buffer=nats_buffer)

                watcher.clear_trigger()
                remaining = compute_pending(store, time.time())

            run_waiting_recalibrations(store, waiting, time.time(),
                                       buffer=nats_buffer)

            # Check daily schedule
            now = time.time()
            if should_run_daily(store, now, daily_last_run):
                log.info("Running daily calibration")
                for side in CAL_SIDES:
                    for st in SCHEDULED_SENSOR_TYPES:
                        run_calibration(store, side, st, triggered_by="daily",
                                        buffer=nats_buffer)
                daily_last_run = now
                remaining = compute_pending(store, time.time())

            # Retry any still-missing/failed profiles as samples accrue.
            now = time.time()
            if now - last_retry >= CAL_RETRY_INTERVAL_S:
                last_retry = now
                remaining = run_pending_calibrations(store, now, "retry",
                                                     buffer=nats_buffer)
                if not remaining:
                    log.info("All calibration profiles now present")

            _shutdown.wait(timeout=10)  # poll every 10s

    except NatsFollowerError as e:
        log.error("NATS collector lost (%s) — exiting for systemd restart/re-probe", e)
        sys.exit(1)
    except Exception as e:
        log.exception("Fatal error: %s", e)
        sys.exit(1)
    finally:
        store.close()
        log.info("Shutdown complete")


if __name__ == "__main__":
    main()
