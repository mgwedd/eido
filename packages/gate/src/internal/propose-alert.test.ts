import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { IntentOrigin } from "./intents"
import { dataPlaneHandler } from "./routes"
import { sample, setup } from "./test-fixtures"
import type { Setup } from "./test-fixtures"

let s: Setup

beforeEach(() => {
  s = setup()
})
afterEach(() => {
  s.cleanup()
})

it.each<[IntentOrigin, number]>([
  ["reactive", 1],
  ["task", 1],
  ["proactive", 0],
])("a %s proposal that waits sends %i alerts", async (origin, alerts) => {
  const notifyPending = vi.fn()
  const handler = dataPlaneHandler(() => ({
    db: s.db,
    policy: s.policy,
    notifyPending,
  }))
  const reply = await handler({
    method: "POST",
    path: "/intents",
    query: new URLSearchParams(),
    headers: { contentType: "application/json" },
    body: () =>
      Promise.resolve({
        ok: true,
        text: JSON.stringify({ intent: sample("email.send"), origin }),
      }),
  })
  expect(reply).toMatchObject({ status: 201, body: { state: "pending" } })
  expect(notifyPending).toHaveBeenCalledTimes(alerts)
})
