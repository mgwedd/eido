import { describe, expect, it } from "vitest"

import {
  COPY_WINDOWS,
  copiedNotice,
  copyLogs,
  copyTrace,
} from "@/lib/dev-panel/copy"
import type { LogRow } from "@/lib/dev-panel/logs"

const NOW = new Date("2026-12-01T10:01:00.000Z")
const TRACE = "0123456789abcdef"

const row = (over: Partial<LogRow> & Pick<LogRow, "at" | "event">): LogRow => ({
  service: "gate",
  level: "info",
  component: "gate",
  trace: null,
  fields: {},
  text: "",
  reason: null,
  ...over,
})

/** The two traced records as Copy should write them: redacted, oldest first. */
const TRACED =
  '{"ts":"2026-12-01T10:00:40.000Z","level":"info","component":"core","event":"request.start","trace":"0123456789abcdef","msg":"from [redacted-email]"}\n' +
  '{"ts":"2026-12-01T10:00:50.000Z","level":"info","component":"gate","event":"request.end","trace":"0123456789abcdef","route":"/today","status":200,"token":"[redacted]"}\n'

// Newest first, as the panel holds them.
const rows: LogRow[] = [
  row({
    at: "2026-12-01T10:00:50.000Z",
    event: "request.end",
    trace: TRACE,
    fields: { route: "/today", status: 200, token: "t0k3n-value" },
  }),
  row({
    service: "core",
    component: "core",
    at: "2026-12-01T10:00:40.000Z",
    event: "request.start",
    trace: TRACE,
    fields: { msg: "from someone.private@example.test" },
  }),
  row({ service: "web", component: "web", at: null, event: "output" }),
  row({ at: "2026-12-01T10:00:29.000Z", event: "listening" }),
]

describe("copyLogs", () => {
  it("copies the last 30 s as redacted JSONL, oldest first, leaving out a 31 s old record", () => {
    expect(copyLogs(rows, NOW)).toEqual({
      text: TRACED,
      count: 2,
    })
  })

  it("includes the 31 s old record in the 2 min window, and never an undated line", () => {
    const copied = copyLogs(rows, NOW, COPY_WINDOWS[1])
    expect(copied.count).toBe(3)
    expect(copied.text.split("\n")[0]).toBe(
      '{"ts":"2026-12-01T10:00:29.000Z","level":"info","component":"gate","event":"listening"}'
    )
  })

  it("copies nothing when no record is in the window", () => {
    expect(copyLogs(rows, new Date("2026-12-02T00:00:00.000Z"))).toEqual({
      text: "",
      count: 0,
    })
  })

  it("keeps the order a file wrote records that share a time", () => {
    const at = "2026-12-01T10:00:59.000Z"
    const same = [row({ at, event: "second" }), row({ at, event: "first" })]
    expect(
      copyLogs(same, NOW)
        .text.trimEnd()
        .split("\n")
        .map((line) => line.match(/"event":"(\w+)"/)?.[1])
    ).toEqual(["first", "second"])
  })
})

describe("copyTrace", () => {
  it("copies only the trace's records, oldest first, whatever their age", () => {
    expect(copyTrace(rows, TRACE)).toEqual({ text: TRACED, count: 2 })
    expect(copyTrace(rows, "ffffffffffffffff")).toEqual({ text: "", count: 0 })
  })
})

describe("copiedNotice", () => {
  it("says how many records were copied", () => {
    expect(copiedNotice("logs", 1)).toBe("Copied 1 record.")
    expect(copiedNotice("logs", 0)).toBe("Copied 0 records.")
    expect(copiedNotice("trace", 2)).toBe("Copied 2 records of the trace.")
  })
})
