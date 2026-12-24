import type { Fact } from "@eido/schemas"
import { describe, expect, test } from "vitest"
import { createHealthReporter, HEALTH_REPORT_MS } from "./report"

function setup() {
  const state = {
    at: 0,
    facts: [{ check: "gmail.sync", code: "synced" }] as Fact[],
    fails: undefined as Error | undefined,
  }
  const sent: Fact[][] = []
  const logged: [string, unknown][] = []
  const tick = createHealthReporter({
    client: {
      report: (facts) => {
        if (state.fails !== undefined) return Promise.reject(state.fails)
        sent.push([...facts])
        return Promise.resolve()
      },
    },
    facts: () => Promise.resolve(state.facts),
    log: (event, fields) => logged.push([event, fields]),
    now: () => state.at,
  })
  return { state, sent, logged, tick }
}

describe("createHealthReporter", () => {
  test("sends at once, then on a change, and else every five minutes", async () => {
    const { state, sent, tick } = setup()
    await tick()
    state.at = HEALTH_REPORT_MS - 1
    await tick()
    expect(sent).toHaveLength(1)
    state.facts = [{ check: "gmail.sync", code: "failing" }]
    await tick()
    expect(sent.at(-1)).toEqual(state.facts)
    state.at += HEALTH_REPORT_MS - 1
    await tick()
    expect(sent).toHaveLength(2)
    state.at += 1
    await tick()
    expect(sent).toHaveLength(3)
  })

  test("sends again at the next tick what the gate did not take, and logs a silence once", async () => {
    const { state, sent, logged, tick } = setup()
    state.fails = new Error("socket /private/path is away")
    await tick()
    await tick()
    expect(logged).toEqual([["health_report_failed", { reason: "Error" }]])
    state.fails = undefined
    await tick()
    expect(sent).toHaveLength(1)
    state.fails = new Error("away again")
    state.at += HEALTH_REPORT_MS
    await tick()
    expect(logged).toHaveLength(2)
  })
})
