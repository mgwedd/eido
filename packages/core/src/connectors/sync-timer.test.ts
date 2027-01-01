import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { MAC_RETRY_MS, startSyncTimer } from "./sync-timer"

const TICK = 5 * 60_000
const START = Date.parse("2026-11-02T07:30:00.000Z")

beforeEach(() => {
  vi.useFakeTimers({ now: START })
})
afterEach(() => {
  vi.useRealTimers()
})

/** A timer whose runs are counted; `waits` answers, per run, how long the gate holds the next read. */
function started(waits: (number | undefined | Error)[]) {
  const runs: number[] = []
  const timer = startSyncTimer(
    () => {
      runs.push(Date.now() - START)
      return Promise.resolve()
    },
    TICK,
    () => {
      const wait = waits[runs.length - 1]
      return wait instanceof Error
        ? Promise.reject(wait)
        : Promise.resolve(wait === undefined ? undefined : Date.now() + wait)
    }
  )
  return { runs, timer }
}

describe("a sync timer", () => {
  test("runs one more when asked to, and none once it is stopped", async () => {
    const { runs, timer } = started([])
    await vi.advanceTimersByTimeAsync(1_000)
    timer.runNow()
    expect(runs).toEqual([0, 1_000])
    timer.stop()
    timer.runNow()
    expect(runs).toHaveLength(2)
  })

  test("runs again when the gate allows it, not at the next tick, after a run that stayed on this Mac", async () => {
    const { runs, timer } = started([60_000])
    await vi.advanceTimersByTimeAsync(TICK - 1)
    expect(runs).toEqual([0, 61_000])
    timer.stop()
  })

  test("gives the network half a minute, however soon the gate would allow a read", async () => {
    const { runs, timer } = started([1000, 2000])
    await vi.advanceTimersByTimeAsync(TICK - 1)
    expect(runs).toEqual([0, MAC_RETRY_MS, 2 * MAC_RETRY_MS])
    timer.stop()
  })

  test("keeps to its ticks after any other run, and when the gate cannot say", async () => {
    const { runs, timer } = started([undefined, new Error("no gate")])
    await vi.advanceTimersByTimeAsync(3 * TICK - 1)
    expect(runs).toEqual([0, TICK, 2 * TICK])
    timer.stop()
  })

  test("does not come back for a failure older than the run, which read nothing", async () => {
    const { runs, timer } = started([-1])
    await vi.advanceTimersByTimeAsync(TICK - 1)
    expect(runs).toEqual([0])
    timer.stop()
  })

  test("a tick that comes first replaces the retry", async () => {
    const { runs, timer } = started([TICK + 60_000])
    await vi.advanceTimersByTimeAsync(2 * TICK - 1)
    expect(runs).toEqual([0, TICK])
    timer.stop()
  })

  test("a stopped timer makes no retry", async () => {
    const { runs, timer } = started([60_000])
    await vi.advanceTimersByTimeAsync(1000)
    timer.stop()
    await vi.advanceTimersByTimeAsync(TICK)
    expect(runs).toEqual([0])
  })
})
