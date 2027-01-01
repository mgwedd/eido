import { setTimeout as pause } from "node:timers/promises"
import { describe, expect, it } from "vitest"
import { onStep } from "./pace"

const never = new AbortController().signal
const STEP = 300

/** How many steps a search took whose own work takes this long. */
async function steps(workMs: number): Promise<number> {
  const from = performance.now()
  expect(await onStep(never, () => pause(workMs, "found"), STEP)).toBe("found")
  return Math.round((performance.now() - from) / STEP)
}

describe("onStep", () => {
  it("invariant: takes the same time whether the work took none or most of a step", async () => {
    expect([await steps(0), await steps(150)]).toEqual([1, 1])
  })

  it("goes on to the next whole step when the work took longer", async () => {
    expect(await steps(STEP + 60)).toBe(2)
  })

  it("does not wait on once nobody waits for it", async () => {
    const stop = new AbortController()
    const from = performance.now()
    const search = onStep(stop.signal, () => Promise.resolve([]), 60_000)
    setTimeout(() => stop.abort(), 5)
    await expect(search).rejects.toThrow(/abort/)
    expect(performance.now() - from).toBeLessThan(30_000)
  })
})
