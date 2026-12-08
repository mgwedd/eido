import { describe, expect, it } from "vitest"

import {
  createLogger,
  errorFields,
  eventLevel,
  formatRecord,
  isTraceId,
  makeRecord,
  newTraceId,
  outputRecord,
  parseRecord,
  prettyRecord,
  pruneLines,
  pruneLogFile,
  textLevel,
  traceFrom,
  type LogFile,
  type Logger,
} from "./record"

const NOW = new Date("2026-12-07T12:00:00.000Z")
const DAY = 24 * 60 * 60 * 1000
const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ4In0", "c2ln"].join(".")

function memoryFile(initial: string | null = null): LogFile & {
  text: () => string | null
  replaced: number
} {
  let text = initial
  const file = {
    replaced: 0,
    append(line: string) {
      text = (text ?? "") + line
    },
    read: () => text,
    replace(next: string) {
      file.replaced += 1
      text = next
    },
    text: () => text,
  }
  return file
}

const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString()

describe("makeRecord and formatRecord", () => {
  it("writes ts, level, component, event, trace, then the redacted fields", () => {
    const line = formatRecord(
      makeRecord(
        "gate",
        "request.end",
        {
          route: "/intents",
          status: 503,
          ms: 12,
          token: "abc",
          ts: "spoofed",
          level: "debug",
        },
        NOW,
        { trace: "0123456789abcdef" }
      )
    )
    expect(line).toBe(
      '{"ts":"2026-12-07T12:00:00.000Z","level":"error","component":"gate","event":"request.end","trace":"0123456789abcdef","route":"/intents","status":503,"ms":12,"token":"[redacted]"}'
    )
  })

  it("takes a declared level and drops a bad trace", () => {
    const record = makeRecord("core", "sync.start", {}, NOW, {
      level: "debug",
      trace: "bad trace!",
    })
    expect(record.level).toBe("debug")
    expect(record.trace).toBeNull()
  })

  it("rejects a non-primitive field at compile time", () => {
    // @ts-expect-error a log field holds primitives only, never an object such as a message
    const record = makeRecord("core", "x", { mail: { body: "hi" } }, NOW)
    expect(record.fields["mail"]).toBe("[redacted]")
  })
})

describe("levels", () => {
  it("reads events by their name and status", () => {
    expect(eventLevel("audit.append_failed", null)).toBe("error")
    expect(eventLevel("approval_denied", null)).toBe("error")
    expect(eventLevel("sync.error", null)).toBe("error")
    expect(eventLevel("request", 502)).toBe("error")
    expect(eventLevel("vault_unavailable", null)).toBe("warn")
    expect(eventLevel("request", 404)).toBe("warn")
    expect(eventLevel("listening", 200)).toBe("info")
  })

  it("reads free text by its words", () => {
    expect(textLevel("Error: listen EADDRINUSE :::3000")).toBe("error")
    expect(textLevel("warning: something deprecated")).toBe("warn")
    expect(textLevel("ready in 2.1s")).toBe("info")
  })
})

describe("outputRecord", () => {
  it("makes stderr at least a warning and stdout read by its words", () => {
    expect(outputRecord("web", "stderr", "compiled", NOW).level).toBe("warn")
    expect(outputRecord("web", "stderr", "fatal crash", NOW).level).toBe(
      "error"
    )
    expect(outputRecord("web", "stdout", "ready", NOW).level).toBe("info")
  })

  it("redacts the message", () => {
    expect(
      formatRecord(outputRecord("core", "stdout", `user x@example.test`, NOW))
    ).toBe(
      '{"ts":"2026-12-07T12:00:00.000Z","level":"info","component":"core","event":"output","msg":"user [redacted-email]"}'
    )
  })
})

describe("parseRecord", () => {
  it("reads a record back, redacting denied fields and values again", () => {
    expect(
      parseRecord(
        JSON.stringify({
          ts: "2026-12-07T12:00:00.000Z",
          level: "warn",
          component: "gate",
          event: "egress.refused",
          trace: "0123456789abcdef",
          reason: "connector_disabled",
          password: "hunter2",
          msg: `session ${JWT}`,
          nested: { a: 1 },
        })
      )
    ).toEqual({
      ts: "2026-12-07T12:00:00.000Z",
      level: "warn",
      component: "gate",
      event: "egress.refused",
      trace: "0123456789abcdef",
      fields: {
        reason: "connector_disabled",
        password: "[redacted]",
        msg: "session [redacted-token]",
        nested: "[redacted]",
      },
    })
  })

  it("refuses lines that are not records", () => {
    const base = {
      ts: "2026-12-07T12:00:00.000Z",
      level: "info",
      component: "core",
      event: "x",
    }
    expect(parseRecord("plain text")).toBeNull()
    expect(parseRecord("{not json")).toBeNull()
    expect(parseRecord("[1]")).toBeNull()
    expect(parseRecord(JSON.stringify({ ...base, ts: "yesterday" }))).toBeNull()
    expect(parseRecord(JSON.stringify({ ...base, level: "trace" }))).toBeNull()
    expect(parseRecord(JSON.stringify({ ...base, component: "x" }))).toBeNull()
    expect(parseRecord(JSON.stringify({ ...base, event: "a b" }))).toBeNull()
    expect(parseRecord(JSON.stringify({ ...base, trace: 5 }))?.trace).toBeNull()
  })
})

describe("prettyRecord", () => {
  it("prints time, level, component, event, fields, short trace and message", () => {
    expect(
      prettyRecord({
        ts: "2026-12-07T12:00:01.234Z",
        level: "info",
        component: "core",
        event: "request.end",
        trace: "0123456789abcdef",
        fields: {
          msg: "done",
          route: "/x",
          ok: true,
          note: "two words",
          empty: "",
        },
      })
    ).toBe(
      '12:00:01.234 INFO  core request.end route=/x ok=true note="two words" empty="" trace=01234567 done'
    )
  })
})

describe("pruneLines", () => {
  it("keeps a 6-day-old record and removes an 8-day-old one", () => {
    const old = JSON.stringify({ ts: at(8 * DAY), event: "old" })
    const recent = JSON.stringify({ ts: at(6 * DAY), event: "recent" })
    expect(pruneLines(`${old}\n${recent}\n`, NOW)).toBe(`${recent}\n`)
  })

  it("reads legacy `at` lines and carries undated lines with the line before", () => {
    const text = [
      "leading text",
      JSON.stringify({ at: at(9 * DAY), event: "legacy" }),
      "after legacy",
      JSON.stringify({ at: at(DAY), event: "kept" }),
      "after kept",
      "[1]",
    ].join("\n")
    expect(pruneLines(text, NOW)).toBe(
      `${JSON.stringify({ at: at(DAY), event: "kept" })}\nafter kept\n[1]\n`
    )
  })

  it("empties a file with nothing recent", () => {
    expect(pruneLines(JSON.stringify({ ts: at(30 * DAY) }), NOW)).toBe("")
  })
})

describe("pruneLogFile", () => {
  it("writes only when something was removed, and skips a missing file", () => {
    const recent = `${JSON.stringify({ ts: at(DAY) })}\n`
    const file = memoryFile(recent)
    pruneLogFile(file, NOW)
    expect(file.replaced).toBe(0)
    const missing = memoryFile(null)
    pruneLogFile(missing, NOW)
    expect(missing.text()).toBeNull()
  })
})

describe("createLogger", () => {
  it("trims at start, appends records with the trace, and trims again a day later", () => {
    const eightDays = `${JSON.stringify({ ts: at(8 * DAY), event: "old" })}\n`
    const file = memoryFile(eightDays)
    let clock = NOW
    const echoed: string[] = []
    const log: Logger = createLogger({
      component: "core",
      file,
      now: () => clock,
      trace: () => "fedcba9876543210",
      echo: (record) => echoed.push(record.event),
    })
    expect(file.text()).toBe("")
    log("sync.start", { connector: "gmail" })
    expect(file.text()).toBe(
      '{"ts":"2026-12-07T12:00:00.000Z","level":"info","component":"core","event":"sync.start","trace":"fedcba9876543210","connector":"gmail"}\n'
    )
    clock = new Date(NOW.getTime() + 8 * DAY)
    log("sync.end", {}, "debug")
    expect(file.text()).toBe(
      '{"ts":"2026-12-15T12:00:00.000Z","level":"debug","component":"core","event":"sync.end","trace":"fedcba9876543210"}\n'
    )
    expect(echoed).toEqual(["sync.start", "sync.end"])
  })

  it("uses the real clock and no trace by default", () => {
    const file = memoryFile()
    createLogger({ component: "gate", file })("started")
    const record = parseRecord(file.text() ?? "")
    expect(record?.event).toBe("started")
    expect(record?.trace).toBeNull()
  })
})

describe("trace ids", () => {
  it("mints 16 hex characters and keeps a good incoming id", () => {
    expect(newTraceId()).toMatch(/^[0-9a-f]{16}$/)
    expect(traceFrom("abcdefgh1234")).toBe("abcdefgh1234")
    expect(traceFrom("short")).toMatch(/^[0-9a-f]{16}$/)
    expect(traceFrom(null)).toMatch(/^[0-9a-f]{16}$/)
    expect(isTraceId("x".repeat(65))).toBe(false)
  })
})

describe("errorFields", () => {
  it("logs the name, a code and the redacted message", () => {
    const error = Object.assign(new Error(`open failed for c@example.test`), {
      code: "ENOENT",
    })
    expect(errorFields(error)).toEqual({
      error: "Error",
      msg: "open failed for [redacted-email]",
      errorCode: "ENOENT",
    })
    expect(errorFields(new TypeError("bad"))).toEqual({
      error: "TypeError",
      msg: "bad",
    })
    expect(errorFields("thrown string")).toEqual({ error: "non_error" })
  })
})
