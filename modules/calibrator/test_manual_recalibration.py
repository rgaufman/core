"""A manual capacitance recalibration learns only from readings taken after it
was requested."""

import sqlite3

import pytest

import main

REQUESTED = 1_000_000
SCHEMA = """
CREATE TABLE calibration_profiles (
  id INTEGER PRIMARY KEY, side TEXT, sensor_type TEXT, status TEXT,
  parameters TEXT, quality_score REAL, source_window_start INTEGER,
  source_window_end INTEGER, samples_used INTEGER, error_message TEXT,
  created_at INTEGER, expires_at INTEGER, UNIQUE(side, sensor_type));
CREATE TABLE calibration_runs (
  id INTEGER PRIMARY KEY, side TEXT, sensor_type TEXT, status TEXT,
  parameters TEXT, quality_score REAL, source_window_start INTEGER,
  source_window_end INTEGER, samples_used INTEGER, duration_ms INTEGER,
  triggered_by TEXT, error_message TEXT, created_at INTEGER);
"""


def frames(start, count, level, noise=0.0):
    """capSense2 frames at 2 Hz."""
    out = []
    for i in range(count):
        v = level + noise * (i % 2)
        side = {"values": [v] * 6 + [1.0, 1.0]}
        out.append({"type": "capSense2", "ts": start + i // 2,
                    "left": side, "right": side})
    return out


# A quiet dry cover before the request, a noisier filled one after it.
DRY = frames(REQUESTED - 1800, 1200, 10.0)


@pytest.fixture
def db(tmp_path, monkeypatch):
    path = tmp_path / "biometrics.db"
    with sqlite3.connect(path) as conn:
        conn.executescript(SCHEMA)
    monkeypatch.setattr(main, "BIOMETRICS_DB", path)
    return path


def run_main(monkeypatch, records, now, trigger):
    """One pass of the real main loop over a fake live record buffer."""
    triggers = [trigger] if trigger else []

    class Buffer:
        def __init__(self, _shutdown):
            pass

        def start(self):
            pass

        def raise_if_fatal(self):
            pass

        def snapshot(self):
            return {"capSense2": records}

    class Watcher:
        def check_trigger(self):
            return triggers[0] if triggers else None

        def clear_trigger(self):
            triggers.pop(0)

    class OnePass:
        done = False

        def is_set(self):
            return self.done

        def wait(self, timeout=None):
            self.done = True

    monkeypatch.setattr(main, "wait_for_nats", lambda _s: True)
    monkeypatch.setattr(main, "NatsRecordBuffer", Buffer)
    monkeypatch.setattr(main, "CalibrationWatcher", Watcher)
    monkeypatch.setattr(main, "_shutdown", OnePass())
    monkeypatch.setattr(main, "run_pending_calibrations", lambda *a, **k: set())
    monkeypatch.setattr(main, "should_run_daily", lambda *a, **k: False)
    monkeypatch.setattr(main.time, "time", lambda: now)
    main.main()


def profile(path, side="left"):
    store = main.CalibrationStore(path)
    row = store._get_conn().execute(
        "SELECT * FROM calibration_profiles WHERE side=?", (side,)).fetchone()
    store.close()
    return dict(row) if row else None


REQUEST = {"side": "left", "sensor_type": "capacitance", "ts": REQUESTED}


def test_learns_only_from_readings_after_the_request(db, monkeypatch):
    records = DRY + frames(REQUESTED, 400, 34.0, noise=0.4)
    run_main(monkeypatch, records, REQUESTED + 200, REQUEST)

    row = profile(db)
    assert row["status"] == "completed"
    assert row["source_window_start"] >= REQUESTED
    assert '"mean": 34.2' in row["parameters"]


def test_waits_for_a_full_window_and_resumes_after_a_restart(db, monkeypatch):
    run_main(monkeypatch, DRY + frames(REQUESTED, 299, 34.0), REQUESTED + 150, REQUEST)
    assert profile(db)["status"] == "pending"

    # A new process, with the trigger file already consumed.
    run_main(monkeypatch, DRY + frames(REQUESTED, 300, 34.0), REQUESTED + 160, None)
    assert profile(db)["status"] == "completed"
    assert '"mean": 34.0' in profile(db)["parameters"]


def test_fails_clearly_rather_than_using_too_little_data(db, monkeypatch):
    late = frames(REQUESTED + main.MANUAL_CAP_DEADLINE_S + 1, 400, 34.0)
    run_main(monkeypatch, DRY + frames(REQUESTED, 100, 34.0) + late,
             REQUESTED + main.MANUAL_CAP_DEADLINE_S, REQUEST)

    row = profile(db)
    assert row["status"] == "failed"
    assert "100 of 300" in row["error_message"]


def test_raw_file_scan_honours_the_span(monkeypatch, tmp_path):
    monkeypatch.setattr(main, "RAW_DATA_DIR", tmp_path)
    (tmp_path / "a.RAW").write_bytes(b"x")
    payloads = [DRY[0], frames(REQUESTED, 1, 34.0)[0]]
    monkeypatch.setattr(main.cbor2, "loads", lambda record: record, raising=False)

    def read(_f):
        if not payloads:
            raise EOFError
        return payloads.pop(0)

    monkeypatch.setattr(main, "read_raw_record", read)
    monkeypatch.setattr(main.time, "time", lambda: REQUESTED + 60)
    records = main.load_recent_records(since=REQUESTED, until=REQUESTED + 600)
    assert [r["ts"] for r in records["capSense2"]] == [REQUESTED]
