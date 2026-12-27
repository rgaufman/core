/** `when_empty` power schedules: staying on past the off time while the bed is occupied. */
import { resetControlDatabase } from '@/src/temperature/tests/databaseFixture'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type BetterSqlite3 from 'better-sqlite3'

const setPower = vi.fn(async () => {})

vi.mock('@/src/hardware/dacMonitor.instance', () => ({
  getSharedHardwareClient: () => ({ connect: vi.fn(async () => {}), setPower }),
}))
vi.mock('@/src/streaming/broadcastMutationStatus', () => ({ broadcastMutationStatus: vi.fn() }))
vi.mock('@/src/hardware/deviceStateSync', () => ({ markSideMutated: vi.fn() }))

type Presence = 'person' | 'pet' | 'empty' | 'unsensable'
let presence: Presence

vi.mock('@/src/lib/occupancy', () => ({
  getOccupancy: () => ({
    occupied: presence === 'person' || presence === 'pet',
    available: presence !== 'unsensable',
    classification: presence === 'person' ? 'person' : presence === 'pet' ? 'light' : 'none',
  }),
}))

vi.mock('@/src/db', async () => {
  const BetterSqlite3 = (await import('better-sqlite3')).default
  const { drizzle } = await import('drizzle-orm/better-sqlite3')
  const schema = await import('@/src/db/schema')
  const primary = new BetterSqlite3(':memory:')
  return { db: drizzle(primary, { schema }), sqlite: primary, closeDatabase: vi.fn() }
})

import * as dbModule from '@/src/db'
import { startAutoOffWatcher, stopAutoOffWatcher } from '@/src/services/autoOffWatcher'

const { sqlite } = dbModule as typeof dbModule & { sqlite: BetterSqlite3.Database }

const MIN = 60_000
// Monday 1 June 2026, UTC: on Sunday 21:00, off Monday 07:00.
const OFF = Date.parse('2026-06-01T07:00:00Z')

const run = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const seconds = (ms: number) => Math.floor(ms / 1000)

function schedule(endAction: string, offTime = '07:00', updatedAt = OFF - 86_400_000): void {
  sqlite.prepare(`INSERT INTO power_schedules (side, day_of_week, on_time, off_time, on_temperature, end_action, updated_at)
    VALUES ('left', 'monday', '21:00', ?, 75, ?, ?)`).run(offTime, endAction, seconds(updatedAt))
}

function switchOn(at: number): void {
  sqlite.prepare('UPDATE device_state SET is_powered = 1, powered_on_at = ? WHERE side = \'left\'').run(seconds(at))
}

/** Jump the clock, then poll: simulating every tick across hours is slow. */
async function runFrom(after: number, ms: number): Promise<void> {
  vi.setSystemTime(OFF + after * MIN)
  await run(ms)
}

/** Start the watcher `after` minutes past the off time. */
async function start(after = 0): Promise<void> {
  vi.setSystemTime(OFF + after * MIN)
  startAutoOffWatcher()
  await run(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  setPower.mockClear()
  presence = 'person'
  resetControlDatabase(sqlite)
  sqlite.exec(`INSERT INTO device_settings (id, timezone) VALUES (1, 'UTC');
    INSERT INTO side_settings (side, name) VALUES ('left', 'Left'), ('right', 'Right');
    INSERT INTO device_state (side, is_powered) VALUES ('left', 0), ('right', 0);`)
  switchOn(OFF - 10 * 60 * MIN)
})

afterEach(async () => {
  await stopAutoOffWatcher()
  vi.useRealTimers()
})

describe('autoOffWatcher: when_empty schedules', () => {
  it('stays on while a person is in bed, then turns off after 30 empty minutes', async () => {
    schedule('when_empty')
    await start()
    await run(60 * MIN)
    expect(setPower).not.toHaveBeenCalled()
    presence = 'empty'
    await run(30 * MIN)
    expect(setPower).not.toHaveBeenCalled() // first empty reading was one poll ago
    await run(MIN)
    expect(setPower).toHaveBeenCalledExactlyOnceWith('left', false)
  })

  it('counts a pet as empty', async () => {
    schedule('when_empty')
    presence = 'pet'
    await start()
    await run(30 * MIN)
    expect(setPower).toHaveBeenCalledExactlyOnceWith('left', false)
  })

  it('restarts the 30 minutes after a brief return', async () => {
    schedule('when_empty')
    presence = 'empty'
    await start()
    await run(29 * MIN)
    presence = 'person'
    await run(MIN)
    presence = 'empty'
    await run(30 * MIN)
    expect(setPower).not.toHaveBeenCalled()
    await run(MIN)
    expect(setPower).toHaveBeenCalledOnce()
  })

  it('waits for the six hour cap when the sensor is lost', async () => {
    schedule('when_empty')
    presence = 'empty'
    await start()
    await run(10 * MIN)
    presence = 'unsensable'
    await runFrom(358, MIN)
    expect(setPower).not.toHaveBeenCalled()
    await run(MIN)
    expect(setPower).toHaveBeenCalledExactlyOnceWith('left', false)
  })

  it('turns off at the cap with a person still in bed', async () => {
    schedule('when_empty')
    await start()
    await runFrom(358, MIN)
    expect(setPower).not.toHaveBeenCalled()
    await run(MIN)
    expect(setPower).toHaveBeenCalledOnce()
  })

  it('applies to a restart inside the window', async () => {
    schedule('when_empty')
    presence = 'empty'
    await start(120)
    await run(30 * MIN)
    expect(setPower).toHaveBeenCalledOnce()
  })

  it.each([
    ['a side switched on after the off time', () => {
      schedule('when_empty')
      switchOn(OFF + MIN)
    }],
    ['a row changed after the off time', () => schedule('when_empty', '07:00', OFF + MIN)],
    ['a disabled row', () => {
      schedule('when_empty')
      sqlite.exec('UPDATE power_schedules SET enabled = 0')
    }],
    ['an always-on side', () => {
      schedule('when_empty')
      sqlite.exec('UPDATE side_settings SET always_on = 1')
    }],
    ['a run-once side', () => {
      schedule('when_empty')
      sqlite.prepare(`INSERT INTO run_once_sessions (side, set_points, wake_time, expires_at, status)
        VALUES ('left', '[]', '07:00', ?, 'active')`).run(seconds(OFF + 86_400_000))
    }],
    ['a turn_off row', () => schedule('turn_off')],
    ['a maintain row', () => schedule('maintain')],
    ['a later night that has begun', () => {
      schedule('when_empty')
      sqlite.exec(`INSERT INTO power_schedules (side, day_of_week, on_time, off_time, on_temperature, updated_at)
        VALUES ('left', 'monday', '08:00', '23:00', 75, 0)`)
    }],
  ])('leaves %s alone', async (_name, arrange) => {
    arrange()
    presence = 'empty'
    await start(61)
    await run(31 * MIN) // past the empty time
    await runFrom(361, MIN) // and past the cap
    expect(setPower).not.toHaveBeenCalled()
  })

  it('handles an off time just before midnight', async () => {
    // Monday 23:30 off, checked on Tuesday.
    schedule('when_empty', '23:30')
    switchOn(OFF)
    presence = 'empty'
    vi.setSystemTime(Date.parse('2026-06-02T00:10:00Z'))
    startAutoOffWatcher()
    await run(30 * MIN)
    expect(setPower).toHaveBeenCalledOnce()
  })
})
