import type { LogFile } from "@eido/schemas"
import { describe, expect, it } from "vitest"

import {
  settingNames,
  stackLog,
  stackRecord,
  supervisorLog,
} from "./log-lines.ts"

const AT = new Date("2030-01-02T09:00:00.000Z")

/** A log file in memory, holding `initial`. */
function memoryFile(initial: string | null = null): LogFile & {
  text: () => string | null
} {
  let text = initial
  return {
    text: () => text,
    append: (line) => {
      text = (text ?? "") + line
    },
    read: () => text,
    replace: (next) => {
      text = next
    },
  }
}

const lines = (file: { text: () => string | null }) =>
  (file.text() ?? "").trimEnd().split("\n")

// Built at run time so the source holds no secret-shaped literal.
const jwt = [
  "eyJhbGciOiJIUzI1NiJ9",
  "eyJzdWIiOiJvd25lciJ9",
  "c2lnbmF0dXJl",
].join(".")

describe("stackRecord", () => {
  it("passes a service's record through with denied fields redacted again", () => {
    const line =
      '{"ts":"2030-01-02T08:59:59.000Z","level":"info","component":"gate","event":"request.end","trace":"abcdef0123456789","route":"/today","status":200,"token":"t0k3n-value"}'
    expect(stackRecord("gate", "stdout", line, AT)).toEqual({
      ts: "2030-01-02T08:59:59.000Z",
      level: "info",
      component: "gate",
      event: "request.end",
      trace: "abcdef0123456789",
      fields: { route: "/today", status: 200, token: "[redacted]" },
    })
  })

  it("wraps third-party text as an output record at the level its stream and words give", () => {
    expect(stackRecord("web", "stdout", "  ▲ Next.js ready", AT)).toEqual({
      ts: "2030-01-02T09:00:00.000Z",
      level: "info",
      component: "web",
      event: "output",
      trace: null,
      fields: { msg: "▲ Next.js ready" },
    })
    expect(stackRecord("web", "stderr", "compiled /today", AT)?.level).toBe(
      "warn"
    )
    expect(
      stackRecord("core", "stdout", "Error: ECONNREFUSED 127.0.0.1", AT)?.level
    ).toBe("error")
  })

  it("redacts an email or a JWT in a line of output", () => {
    expect(
      stackRecord("web", "stdout", `owner@example.test sent ${jwt}`, AT)?.fields
    ).toEqual({ msg: "[redacted-email] sent [redacted-token]" })
  })

  it("skips a blank line and drops a trailing carriage return", () => {
    expect(stackRecord("web", "stdout", "   \r", AT)).toBeNull()
    expect(stackRecord("web", "stdout", "ready\r", AT)?.fields).toEqual({
      msg: "ready",
    })
  })
})

describe("stackLog", () => {
  it("writes JSONL only to the file and readable lines to the terminal", () => {
    const file = memoryFile()
    const terminal: string[] = []
    const log = stackLog({
      component: "web",
      file,
      now: () => AT,
      terminal: (line) => terminal.push(line),
    })
    log.note("process.start", { service: "web" })
    log.stdout.push("ready on ")
    log.stdout.push("http://127.0.0.1:3000/today?code=abc\n\n")
    log.stderr.push("warn: slow compile")
    log.stderr.flush()
    expect(lines(file)).toEqual([
      '{"ts":"2030-01-02T09:00:00.000Z","level":"info","component":"supervisor","event":"process.start","service":"web"}',
      '{"ts":"2030-01-02T09:00:00.000Z","level":"info","component":"web","event":"output","msg":"ready on http://127.0.0.1:3000/today"}',
      '{"ts":"2030-01-02T09:00:00.000Z","level":"warn","component":"web","event":"output","msg":"warn: slow compile"}',
    ])
    expect(terminal).toEqual([
      "09:00:00.000 INFO  supervisor process.start service=web",
      "09:00:00.000 INFO  web  output ready on http://127.0.0.1:3000/today",
      "09:00:00.000 WARN  web  output warn: slow compile",
    ])
  })

  it("keeps a 6-day-old record and drops an 8-day-old one, on open and a day later", () => {
    const eight =
      '{"ts":"2029-12-25T09:00:00.000Z","level":"info","component":"web","event":"output","msg":"old"}'
    const six =
      '{"ts":"2029-12-27T09:00:00.000Z","level":"info","component":"web","event":"output","msg":"recent"}'
    const file = memoryFile(`${eight}\n${six}\n`)
    let now = AT
    const log = stackLog({ component: "web", file, now: () => now })
    expect(lines(file)).toEqual([six])
    // A day and a minute later the six-day record is past seven days and goes on the next write.
    now = new Date("2030-01-03T09:01:00.000Z")
    log.stdout.push("next\n")
    expect(lines(file)).toEqual([
      '{"ts":"2030-01-03T09:01:00.000Z","level":"info","component":"web","event":"output","msg":"next"}',
    ])
  })
})

describe("supervisorLog", () => {
  it("writes supervisor records with the exact fields and echoes the readable form", () => {
    const file = memoryFile()
    const echoed: string[] = []
    const log = supervisorLog({
      file,
      now: () => AT,
      echo: (line) => echoed.push(line),
    })
    log.event("started", {
      pid: 4242,
      startStack: true,
      settings: "EIDO_A,EIDO_B",
    })
    log.line("llama | start failed: owner@example.test")
    expect(lines(file)).toEqual([
      '{"ts":"2030-01-02T09:00:00.000Z","level":"info","component":"supervisor","event":"started","pid":4242,"startStack":true,"settings":"EIDO_A,EIDO_B"}',
      '{"ts":"2030-01-02T09:00:00.000Z","level":"error","component":"supervisor","event":"output","msg":"llama | start failed: [redacted-email]"}',
    ])
    expect(echoed[0]).toBe(
      "09:00:00.000 INFO  supervisor started pid=4242 startStack=true settings=EIDO_A,EIDO_B"
    )
  })

  it("writes without an echo", () => {
    const file = memoryFile()
    supervisorLog({ file, now: () => AT }).event("stopped")
    expect(lines(file)).toEqual([
      '{"ts":"2030-01-02T09:00:00.000Z","level":"info","component":"supervisor","event":"stopped"}',
    ])
  })
})

describe("settingNames", () => {
  it("lists the EIDO_ settings that are set, by name only", () => {
    expect(
      settingNames({
        EIDO_TAILNET_HOST: "mac.example.invalid",
        EIDO_CORE_PORT: "8789",
        EIDO_EMPTY: "",
        HOME: "/home/someone",
        eido_lower: "x",
      })
    ).toBe("EIDO_CORE_PORT,EIDO_TAILNET_HOST")
  })
})
