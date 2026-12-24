import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ConversationCheck } from "./conversation"
import { intentStatus, lapsedIntent, propose } from "./intents"
import { startLapseSweep } from "./lapse-sweep"
import type { LapseSweep } from "./lapse-sweep"
import { sample, setup } from "./test-fixtures"
import type { Setup } from "./test-fixtures"

const MINUTE = 60_000
const DAY = 86_400_000

let s: Setup
let sweep: LapseSweep | undefined
const log = vi.fn()
beforeEach(() => {
  vi.useFakeTimers()
  s = setup()
  log.mockClear()
})
afterEach(async () => {
  await sweep?.stop()
  sweep = undefined
  s.cleanup()
  vi.useRealTimers()
})

function waiting(kind: "email.reply" | "email.forward"): string {
  const result = propose(s.db, s.policy, {
    intent: sample(kind),
    origin: "reactive",
  })
  if (!result.ok || result.state !== "pending") throw new Error("not waiting")
  return result.intentId
}
const start = (check?: ConversationCheck) => {
  sweep = startLapseSweep({ db: s.db, now: Date.now, check, log })
  return sweep
}
const stateOf = (id: string) => intentStatus(s.db, id)?.state

describe("startLapseSweep", () => {
  it("lets go of what waited too long within a minute, with no check configured", async () => {
    const id = waiting("email.forward")
    start()
    vi.setSystemTime(Date.now() + 7 * DAY)
    expect(stateOf(id)).toBe("pending")
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(lapsedIntent(s.db, id)?.reason).toBe("lapsed_waited")
  })

  it("reads conversations at the start and every fifth run, for replies only", async () => {
    const moved = waiting("email.reply")
    const still = waiting("email.reply")
    const forward = waiting("email.forward")
    let answers = [false, false]
    const check = vi.fn<ConversationCheck>(() =>
      Promise.resolve(answers.shift() ?? false)
    )
    start(check)
    await vi.advanceTimersByTimeAsync(0)
    expect(check).toHaveBeenCalledTimes(2)
    answers = [true, false]
    await vi.advanceTimersByTimeAsync(4 * MINUTE)
    expect(check).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(check).toHaveBeenCalledTimes(4)
    expect([moved, still, forward].map(stateOf)).toEqual([
      "rejected",
      "pending",
      "pending",
    ])
  })

  it("never overlaps itself, reads one conversation at a time, and stops only when the read is over", async () => {
    waiting("email.reply")
    waiting("email.reply")
    let answer: ((moved: boolean) => void) | undefined
    const check = vi.fn<ConversationCheck>(
      () => new Promise((resolve) => (answer = resolve))
    )
    const { stop, run } = start(check)
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    void run()
    expect(check).toHaveBeenCalledTimes(1)
    let over = false
    const stopping = stop().then(() => (over = true))
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(over).toBe(false)
    answer?.(false)
    await stopping
    // The second conversation is not started once the gate is closing.
    expect(check).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    expect(check).toHaveBeenCalledTimes(1)
  })

  it("logs a failed run without content and tries again", async () => {
    const id = waiting("email.forward")
    const now = vi.fn(() => Date.now() + 7 * DAY)
    now.mockImplementationOnce(() => {
      throw new Error("synthetic detail")
    })
    sweep = startLapseSweep({ db: s.db, now, log })
    await vi.advanceTimersByTimeAsync(0)
    expect(log.mock.calls).toEqual([["lapse_sweep_failed"]])
    expect(stateOf(id)).toBe("pending")
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(stateOf(id)).toBe("rejected")
  })
})
