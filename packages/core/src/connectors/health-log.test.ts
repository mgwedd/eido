import { createLogger, type GateConnectorHealth } from "@eido/schemas"
import { expect, test } from "vitest"
import { createConnectorHealthLogger, withHealthChangeLog } from "./health-log"

function memoryLog() {
  let text = ""
  const log = createLogger({
    component: "core",
    file: {
      append: (line) => {
        text += line
      },
      read: () => (text === "" ? null : text),
      replace: (next) => {
        text = next
      },
    },
    now: () => new Date("2030-01-02T09:00:00.000Z"),
  })
  const records = () =>
    text
      .split("\n")
      .filter((line) => line !== "")
      .map((line): unknown => JSON.parse(line))
  return { log, records, raw: () => text }
}

type Row = GateConnectorHealth["connectors"][number]

const healthy: Row = {
  name: "gmail",
  health: "healthy",
  consecutiveFailures: 0,
}
const degraded: Row = {
  name: "gmail",
  health: "degraded",
  consecutiveFailures: 1,
  lastError: "http_503",
}

test("a change logs one record with connector, from, to and reason", () => {
  const { log, records } = memoryLog()
  const observe = createConnectorHealthLogger(log)
  observe([healthy])
  observe([degraded])
  expect(records()).toEqual([
    {
      ts: "2030-01-02T09:00:00.000Z",
      level: "warn",
      component: "core",
      event: "connector_health_changed",
      connector: "gmail",
      from: "healthy",
      to: "degraded",
      reason: "http_503",
    },
  ])
})

test("an unchanged poll logs nothing, including a repeated failure or a new error code", () => {
  const { log, records } = memoryLog()
  const observe = createConnectorHealthLogger(log)
  observe([healthy])
  observe([healthy])
  observe([degraded])
  observe([degraded])
  observe([{ ...degraded, consecutiveFailures: 2, lastError: "http_500" }])
  expect(records()).toHaveLength(1)
})

test("recovery logs failing to healthy with reason recovered, at info", () => {
  const { log, records } = memoryLog()
  const observe = createConnectorHealthLogger(log)
  observe([{ ...degraded, health: "open" }])
  observe([healthy])
  expect(records()).toMatchObject([
    { from: "unknown", to: "open", reason: "http_503", level: "warn" },
    { from: "open", to: "healthy", reason: "recovered", level: "info" },
  ])
})

test("a first projection that shows a connector healthy logs nothing; unhealthy logs from unknown", () => {
  const { log, records } = memoryLog()
  const observe = createConnectorHealthLogger(log)
  observe([healthy, { name: "proton", health: "open", consecutiveFailures: 5 }])
  expect(records()).toMatchObject([
    { connector: "proton", from: "unknown", to: "open", reason: "none" },
  ])
})

test("connectors are tracked independently and a session loss reads as unavailable", () => {
  const { log, records } = memoryLog()
  const observe = createConnectorHealthLogger(log)
  observe([healthy, { ...healthy, name: "messages" }])
  observe([
    healthy,
    {
      ...healthy,
      name: "messages",
      unavailable: "session_unavailable",
      lastError: "session_unavailable",
    },
  ])
  expect(records()).toMatchObject([
    {
      connector: "messages",
      from: "healthy",
      to: "unavailable",
      reason: "session_unavailable",
    },
  ])
})

test("a secret, address or query token in the failure reason never reaches the file", () => {
  const { log, raw } = memoryLog()
  const observe = createConnectorHealthLogger(log)
  observe([healthy])
  observe([
    {
      ...degraded,
      lastError:
        "refused: Bearer abc123SECRETvalue password=hunter2 from alice@example.invalid via https://example.invalid/mail?access_token=zzz999",
    },
  ])
  const text = raw()
  for (const leaked of [
    "abc123SECRETvalue",
    "hunter2",
    "alice@example.invalid",
    "zzz999",
  ])
    expect(text).not.toContain(leaked)
  expect(text).toContain("refused:")
})

test("withHealthChangeLog returns the projection unchanged and logs each change once across reads", async () => {
  const { log, records } = memoryLog()
  const projections = [[healthy], [degraded], [degraded]]
  const read = withHealthChangeLog(
    () => Promise.resolve(projections.shift() ?? []),
    createConnectorHealthLogger(log)
  )
  expect(await read()).toEqual([healthy])
  expect(await read()).toEqual([degraded])
  expect(await read()).toEqual([degraded])
  expect(records()).toMatchObject([{ from: "healthy", to: "degraded" }])
})
