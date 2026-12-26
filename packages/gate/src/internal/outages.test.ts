import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { lastOutage, startOutageWatch } from "./outages"
import type { OutageWatch } from "./outages"
import { auditRows, setup } from "./test-fixtures"
import type { Setup } from "./test-fixtures"

const MINUTE = 60_000
const START = Date.parse("2026-12-21T10:00:00.000Z")
/** An ISO time this many minutes after the start. */
const at = (minutes: number) => new Date(START + minutes * MINUTE).toISOString()

let s: Setup
let watch: OutageWatch | undefined
/** When the Mac started; a week before the tests unless one says otherwise. */
let bootedAt: number
const log = vi.fn()

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(START)
  s = setup()
  bootedAt = START - 7 * 24 * 60 * MINUTE
  log.mockClear()
})
afterEach(() => {
  watch?.stop()
  watch = undefined
  s.cleanup()
  vi.useRealTimers()
})

function start(): OutageWatch {
  watch = startOutageWatch({
    db: s.db,
    now: Date.now,
    uptime: () => (Date.now() - bootedAt) / 1000,
    log,
  })
  return watch
}
/** The gate's process ends with no goodbye: nothing it would have done after this happens. */
function crash(): void {
  const now = Date.now()
  vi.clearAllTimers()
  // Clearing the timers also sets the clock back to the real one.
  vi.setSystemTime(now)
  watch = undefined
}
const pass = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * MINUTE)
/** Time goes by and no timer runs, as on a sleeping Mac or with no gate. */
const jump = (minutes: number) =>
  vi.setSystemTime(Date.now() + minutes * MINUTE)
const outages = () =>
  s.db
    .prepare("SELECT started_at, ended_at, reason FROM outages ORDER BY id")
    .all()
    .map((row) => [row["started_at"], row["ended_at"], row["reason"]])
const logged = () =>
  auditRows(s.db)
    .filter((row) => row.action.startsWith("outage."))
    .map((row) => row.action)

describe("a gate that was not running", { timeout: 30_000 }, () => {
  it("knows of no outage the first time it starts", () => {
    start()
    expect(outages()).toEqual([])
    expect(lastOutage(s.db)).toBeUndefined()
  })

  it("counts from the last minute it was awake, and calls no goodbye a crash", async () => {
    start()
    await pass(5)
    crash()
    jump(30)
    start()
    expect(outages()).toEqual([[at(5), at(35), "crashed"]])
    expect(lastOutage(s.db)).toEqual({
      from: at(5),
      to: at(35),
      reason: "crashed",
    })
    expect(logged()).toEqual(["outage.crashed"])
  })

  it("says stopped after a clean stop, and only for the time after it", async () => {
    start()
    await pass(2)
    vi.setSystemTime(Date.now() + 30_000)
    watch?.stop()
    jump(60)
    start()
    expect(outages()).toEqual([[at(2.5), at(62.5), "stopped"]])
    // It runs again, so a crash now is a crash.
    crash()
    jump(10)
    start()
    expect(outages().at(-1)).toEqual([at(62.5), at(72.5), "crashed"])
  })

  it("says that the Mac restarted when it did after the gate was last awake", () => {
    start()
    crash()
    jump(20)
    bootedAt = Date.now() - MINUTE
    start()
    expect(outages()).toEqual([[at(0), at(20), "mac_restarted"]])
  })

  it.each([
    ["a clean stop", () => watch?.stop()],
    ["a crash", crash],
  ])("takes a restart within three minutes of %s for no outage", (_, end) => {
    start()
    end()
    jump(3)
    start()
    expect(outages()).toEqual([])
    crash()
    jump(3.01)
    start()
    expect(outages()).toHaveLength(1)
  })

  it("takes a clock that was set back for no outage", () => {
    start()
    crash()
    jump(-60)
    start()
    expect(outages()).toEqual([])
    crash()
    jump(10)
    start()
    expect(outages()).toEqual([[at(-60), at(-50), "crashed"]])
  })
})

describe("a gate that runs", { timeout: 30_000 }, () => {
  it("knows that the Mac slept when a minute took longer than three", async () => {
    start()
    await pass(1)
    jump(120)
    await pass(1)
    expect(outages()).toEqual([[at(1), at(122), "mac_asleep"]])
    await pass(10)
    expect(outages()).toHaveLength(1)
  })

  it("takes a sleep with a moment awake in it for one outage", async () => {
    start()
    jump(60)
    await pass(1)
    jump(60)
    await pass(1)
    expect(outages()).toEqual([[at(0), at(122), "mac_asleep"]])
    expect(logged()).toEqual(["outage.mac_asleep"])
    // Awake for longer in between: that is another one.
    await pass(1)
    jump(60)
    await pass(1)
    expect(outages()).toHaveLength(2)
  })

  it("knows how long the relay was out of reach, once it is back", async () => {
    const { relay } = start()
    relay(true)
    await pass(4)
    relay(false)
    await pass(1)
    relay(false)
    await pass(9)
    expect(outages()).toEqual([])
    relay(true)
    expect(outages()).toEqual([[at(4), at(14), "relay_unreachable"]])
    expect(logged()).toEqual(["outage.relay_unreachable"])
    await pass(1)
    relay(false)
    await pass(3)
    relay(true)
    expect(outages()).toHaveLength(1)
  })

  it("keeps a relay that is out of reach when the gate stops", async () => {
    const { relay, stop } = start()
    relay(false)
    await pass(10)
    stop()
    expect(outages()).toEqual([[at(0), at(10), "relay_unreachable"]])
    relay(true)
    stop()
    await pass(10)
    expect(outages()).toHaveLength(1)
    expect(s.db.prepare("SELECT at, stopped FROM gate_awake").all()).toEqual([
      { at: at(10), stopped: 1 },
    ])
  })

  it("does not blame the relay for the time the Mac slept", () => {
    const { relay } = start()
    relay(false)
    jump(60)
    relay(true)
    expect(outages()).toEqual([[at(0), at(60), "mac_asleep"]])
  })

  it("keeps the last hundred", async () => {
    const { relay } = start()
    for (let i = 0; i < 101; i += 1) {
      relay(false)
      await pass(4)
      relay(true)
      await pass(1)
    }
    expect(outages()).toHaveLength(100)
    expect(outages()[0]).toEqual([at(5), at(9), "relay_unreachable"])
    expect(logged()).toHaveLength(101)
  })
})

describe("a write that fails", { timeout: 30_000 }, () => {
  it("is logged without content, and the outage is kept for the next minute", async () => {
    start()
    s.db.exec(
      `CREATE TRIGGER broken BEFORE INSERT ON audit_log
       BEGIN SELECT RAISE(ABORT, 'synthetic detail'); END`
    )
    jump(60)
    await pass(1)
    expect(outages()).toEqual([])
    expect(log.mock.calls).toEqual([["outage_watch_failed"]])
    s.db.exec("DROP TRIGGER broken")
    await pass(1)
    expect(outages()).toEqual([[at(0), at(61), "mac_asleep"]])
  })

  it("never stops the gate from starting or running", async () => {
    s.db.exec("DROP TABLE gate_awake")
    const { relay } = start()
    relay(false)
    await pass(1)
    expect(new Set(log.mock.calls.map(([event]) => event as string))).toEqual(
      new Set(["outage_watch_failed"])
    )
  })
})
