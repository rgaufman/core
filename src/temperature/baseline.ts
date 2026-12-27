import type { ScheduleEndAction } from '@/src/lib/scheduleGrouping'
import { DAYS_OF_WEEK, type DayOfWeek } from '@/src/lib/scheduleTime'
import { weeklyWindow, weeklyZone, type WeeklyZone } from '@/src/scheduler/occurrences'
import { timeToDate } from '@/src/scheduler/timeUtils'
import type { TemperatureRequest } from './controller'

export interface WeeklyTarget {
  id: string
  dayOfWeek: DayOfWeek
  time: string
  temperature: number
}

export type RecurringOccurrenceCache = Map<string, { startsAt: number, expiresAt: number }>

/**
 * Weekly occurrences follow the scheduler's cron and timezone semantics
 * (`src/scheduler/occurrences.ts`), computed arithmetically: cron-parser with
 * a `tz` option took ~0.5 s per row on the pod, which with a few hundred rows
 * blocked the event loop for over a minute on the first tick after start.
 */
export function recurringTarget(rows: WeeklyTarget[], timezone: string, now: number, cache: RecurringOccurrenceCache = new Map()): TemperatureRequest | null {
  const activeKeys = new Set<string>()
  let latest: TemperatureRequest | null = null
  let zone: WeeklyZone | null = null
  for (const row of rows) {
    const key = JSON.stringify([timezone, row.dayOfWeek, row.time])
    activeKeys.add(key)
    let occurrence = cache.get(key)
    if (!occurrence || now < occurrence.startsAt || now >= occurrence.expiresAt) {
      const [hour, minute] = row.time.split(':').map(Number)
      // Cache each weekly interval, not just the winning target for one minute:
      // recomputing hundreds of unchanged rows every minute adds up on a Pod CPU.
      zone ??= weeklyZone(now, timezone)
      occurrence = weeklyWindow(zone, DAYS_OF_WEEK.indexOf(row.dayOfWeek), hour, minute, now)
      cache.set(key, occurrence)
    }
    const { startsAt, expiresAt } = occurrence
    const candidate: TemperatureRequest = {
      id: row.id, source: 'schedule', temperature: row.temperature,
      startsAt, expiresAt, createdAt: startsAt, priority: 0,
    }
    if (!latest || startsAt > latest.startsAt || (startsAt === latest.startsAt && row.id < latest.id)) latest = candidate
  }
  for (const key of cache.keys()) {
    if (!activeKeys.has(key)) cache.delete(key)
  }
  return latest
}

export interface PowerWindowRow {
  dayOfWeek: DayOfWeek
  onTime: string
  offTime: string
  endAction: ScheduleEndAction
  /** Unix seconds of the row's last change. */
  updatedAt: number
}

/** A `when_empty` side is off this long after its off time, whatever the sensor says. */
export const WHEN_EMPTY_CAP_MS = 6 * 60 * 60_000
/** Time past the cap in which a late or failed shutdown is still retried. */
const WHEN_EMPTY_RETRY_MS = 60 * 60_000

function weeklyRowWindow(timezone: string, now: number) {
  const zone = weeklyZone(now, timezone)
  return (dayOfWeek: DayOfWeek, time: string) => {
    const [hour, minute] = time.split(':').map(Number)
    return weeklyWindow(zone, DAYS_OF_WEEK.indexOf(dayOfWeek), hour, minute, now)
  }
}

/**
 * The off time of the `when_empty` row that still governs a side, or null.
 * Worked out from the enabled rows and the clock alone, so a restart changes
 * nothing. A later on time, or a change to the row after its off time, ends it.
 */
export function whenEmptyOffAt(rows: PowerWindowRow[], timezone: string, now: number): number | null {
  const window = weeklyRowWindow(timezone, now)
  const offs = rows.filter(row => row.endAction === 'when_empty')
    .map(row => ({ at: window(row.dayOfWeek, row.offTime).startsAt, updatedAt: row.updatedAt * 1_000 }))
    .filter(off => off.updatedAt <= off.at && now - off.at < WHEN_EMPTY_CAP_MS + WHEN_EMPTY_RETRY_MS)
  if (!offs.length) return null
  const offAt = Math.max(...offs.map(off => off.at))
  return rows.some(row => window(row.dayOfWeek, row.onTime).startsAt > offAt) ? null : offAt
}

/**
 * When the scheduled night in progress ends, or null outside one. Each row's
 * on and off jobs fire on the row's own weekday, so an overnight session ends
 * at the next off time of any row. A power-off over a day away belongs to
 * another night: treat it as no end, and leave the firmware's limit alone.
 * A `when_empty` night can run until its cap, after the off time.
 */
export function scheduledSessionEnd(rows: PowerWindowRow[], timezone: string, now: number): number | null {
  const window = weeklyRowWindow(timezone, now)
  const graceMs: Record<ScheduleEndAction, number | null> = { turn_off: 0, maintain: null, when_empty: WHEN_EMPTY_CAP_MS }
  const offs = rows.flatMap((row) => {
    const grace = graceMs[row.endAction]
    return grace === null ? [] : [{ ...window(row.dayOfWeek, row.offTime), grace }]
  })
  if (!offs.length) return null
  const lastOn = Math.max(...rows.map(row => window(row.dayOfWeek, row.onTime).startsAt))
  const lastOff = Math.max(...offs.map(off => off.startsAt))
  if (lastOn <= lastOff) {
    const offAt = whenEmptyOffAt(rows, timezone, now)
    return offAt !== null && now < offAt + WHEN_EMPTY_CAP_MS ? offAt + WHEN_EMPTY_CAP_MS : null
  }
  const next = offs.reduce((a, b) => b.expiresAt + b.grace < a.expiresAt + a.grace ? b : a)
  return next.expiresAt - now <= 24 * 60 * 60_000 ? next.expiresAt + next.grace : null
}

/** Minutes before an alarm its temperature takes over, so the bed is there by wake time. */
export const ALARM_WARMUP_MIN = 30
/** Minutes the alarm temperature holds after the alarm stops vibrating (covers a snooze or two). */
export const ALARM_HOLD_AFTER_MIN = 15

export interface AlarmTemperatureRow extends WeeklyTarget {
  /** The alarm's wake window (minutes); the warm-up covers it when longer. */
  wakeWindow: number
  /** Vibration length (seconds). */
  duration: number
}

export type AlarmOccurrenceCache = Map<string, number>

/** Warm-up lead for an alarm: ALARM_WARMUP_MIN, or its wake window when longer. */
export function alarmWarmupMinutes(wakeWindow: number): number {
  return Math.max(ALARM_WARMUP_MIN, wakeWindow)
}

/**
 * Alarm temperatures, each over its own span: from alarmWarmupMinutes before
 * the alarm (the water needs a while to get there) until ALARM_HOLD_AFTER_MIN
 * after it stops vibrating, at priority 1 so it wins over the night's
 * schedule points. Outside that span the schedule applies — an alarm's
 * temperature no longer lingers as the day's set point until the evening.
 */
export function alarmTemperatureTargets(rows: AlarmTemperatureRow[], timezone: string, now: number, cache: AlarmOccurrenceCache = new Map()): TemperatureRequest[] {
  const out: TemperatureRequest[] = []
  const activeKeys = new Set<string>()
  let zone: WeeklyZone | null = null
  for (const row of rows) {
    const afterMs = row.duration * 1000 + ALARM_HOLD_AFTER_MIN * 60_000
    const key = JSON.stringify([timezone, row.dayOfWeek, row.time, afterMs])
    activeKeys.add(key)
    let alarmAt = cache.get(key)
    if (alarmAt === undefined || now >= alarmAt + afterMs) {
      // The occurrence whose span may still hold now, else the next one.
      const [hour, minute] = row.time.split(':').map(Number)
      const after = now - afterMs
      zone ??= weeklyZone(after, timezone)
      alarmAt = weeklyWindow(zone, DAYS_OF_WEEK.indexOf(row.dayOfWeek), hour, minute, after).expiresAt
      cache.set(key, alarmAt)
    }
    const startsAt = alarmAt - alarmWarmupMinutes(row.wakeWindow) * 60_000
    if (now < startsAt) continue
    out.push({
      id: row.id, source: 'schedule', temperature: row.temperature,
      startsAt, expiresAt: alarmAt + afterMs, createdAt: startsAt, priority: 1,
    })
  }
  for (const key of cache.keys()) {
    if (!activeKeys.has(key)) cache.delete(key)
  }
  return out
}

export interface SessionTarget {
  id: number
  startedAt: Date
  expiresAt: Date
  setPoints: Array<{ time: string, temperature: number }>
}

/** The first point applies immediately; subsequent points keep the session's original clock. */
export function sessionTarget(session: SessionTarget, timezone: string, now: number): TemperatureRequest | null {
  if (session.startedAt.getTime() > now || session.expiresAt.getTime() <= now || !session.setPoints.length) return null
  let temperature = session.setPoints[0].temperature
  let lastPointAt = session.startedAt.getTime()
  for (const point of session.setPoints.slice(1)) {
    const at = timeToDate(point.time, timezone, session.startedAt).getTime()
    if (at <= now && at >= lastPointAt) {
      temperature = point.temperature
      lastPointAt = at
    }
  }
  return {
    id: `run-once:${session.id}`, source: 'run-once', temperature,
    startsAt: session.startedAt.getTime(), expiresAt: session.expiresAt.getTime(),
    createdAt: session.startedAt.getTime(), priority: 0,
  }
}
