import { describe, expect, it } from "vitest"

import { parseDiagnostics } from "@/lib/dev-panel/diagnostics"
import { egressReasonIn, EGRESS_HINTS } from "@/lib/dev-panel/egress"
import {
  fieldText,
  mergeLogs,
  MAX_ROWS,
  parseLog,
  type LogRow,
} from "@/lib/dev-panel/logs"

// Secret-shaped inputs are joined at run time so the repo secret scan does not read them as
// literal keys; the redactor still sees the full shape.
const API_KEY = ["sk", "live-0123456789abcdefABCDEF"].join("-")
const JWT = [
  "eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9",
  "eyJzdWIiOiJvd25lciJ9",
  "c2lnbmF0dXJlLXZhbHVl",
].join(".")
const TRACE = "0123456789abcdef"

/** A record line as a service writes it. */
const record = (fields: Record<string, unknown>) =>
  JSON.stringify({
    ts: "2026-12-01T10:00:00.000Z",
    level: "info",
    component: "gate",
    event: "request.end",
    ...fields,
  })

describe("parseLog", () => {
  it("reads a record with every field, denied names redacted, no allowlist", () => {
    const [row] = parseLog(
      "gate",
      record({
        level: "warn",
        event: "egress.refused",
        trace: TRACE,
        route: "/egress/simplefin",
        status: 403,
        reason: "connector_disabled",
        token: "abc123secretXYZ",
        body: "Dear owner, your mail body",
        subject: "Private subject",
      })
    )
    expect(row).toEqual({
      service: "gate",
      at: "2026-12-01T10:00:00.000Z",
      level: "warn",
      component: "gate",
      event: "egress.refused",
      trace: TRACE,
      fields: {
        route: "/egress/simplefin",
        status: 403,
        reason: "connector_disabled",
        token: "[redacted]",
        body: "[redacted]",
        subject: "[redacted]",
      },
      text: "route=/egress/simplefin status=403 reason=connector_disabled token=[redacted] body=[redacted] subject=[redacted]",
      reason: "connector_disabled",
    } satisfies LogRow)
  })

  it("redacts an email or a JWT in a record's message or error", () => {
    const [row] = parseLog(
      "core",
      record({
        component: "core",
        event: "request.error",
        error: `TypeError: bad session ${JWT}`,
        msg: "mail from someone.private@example.test bounced",
      })
    )
    expect(row?.fields).toEqual({
      error: "TypeError: bad session [redacted-token]",
      msg: "mail from [redacted-email] bounced",
    })
    expect(row?.text).toBe(
      'error="TypeError: bad session [redacted-token]" mail from [redacted-email] bounced'
    )
  })

  it("reads a line that is not a record as an undated, redacted output row", () => {
    const [row] = parseLog(
      "web",
      `Error: auth failed Authorization: Bearer ${API_KEY}`
    )
    expect(row).toEqual({
      service: "web",
      at: null,
      level: "error",
      component: "web",
      event: "output",
      trace: null,
      fields: {
        msg: "Error: auth failed Authorization: [redacted] [redacted]",
      },
      text: "Error: auth failed Authorization: [redacted] [redacted]",
      reason: null,
    } satisfies LogRow)
  })

  it("finds a refusal code in an output line", () => {
    expect(
      parseLog("core", "simplefin read refused (connector_unknown)")[0]?.reason
    ).toBe("connector_unknown")
  })

  it("returns rows newest first and skips blank lines", () => {
    const rows = parseLog("web", "first ok\n\n  \nlast warning\r\n")
    expect(rows.map((r) => [r.text, r.level])).toEqual([
      ["last warning", "warn"],
      ["first ok", "info"],
    ])
  })

  it("keeps the newest MAX_ROWS lines", () => {
    const tail = Array.from({ length: MAX_ROWS + 5 }, (_, i) => `line ${i}`)
    const rows = parseLog("web", tail.join("\n"))
    expect(rows).toHaveLength(MAX_ROWS)
    expect(rows[0]?.text).toBe(`line ${MAX_ROWS + 4}`)
    expect(rows.at(-1)?.text).toBe("line 5")
  })
})

describe("fieldText", () => {
  it("quotes values with spaces, quotes or equals signs, and empty ones", () => {
    expect(
      fieldText({
        msg: "last",
        a: "x y",
        b: "",
        c: 'say "hi"',
        d: "k=v",
        e: null,
        f: true,
      })
    ).toBe('a="x y" b="" c="say \\"hi\\"" d="k=v" e=null f=true last')
  })
})

describe("egressReasonIn", () => {
  it("finds a known refusal code inside a sentence", () => {
    expect(
      egressReasonIn(
        "the SimpleFIN credential is not usable (credential_missing); reconnect it"
      )
    ).toBe("credential_missing")
  })

  it("ignores a code that is only part of a word, and unknown codes", () => {
    expect(egressReasonIn("xconnector_unknown")).toBeNull()
    expect(egressReasonIn("reason=made_up_reason")).toBeNull()
  })

  it("explains connector_unknown as a missing pin", () => {
    expect(EGRESS_HINTS.connector_unknown).toBe(
      "The connector is not pinned in the gate. Connect it on /connectors; the gate pins its reviewed manifest when it does."
    )
  })
})

describe("mergeLogs", () => {
  const row = (
    service: LogRow["service"],
    at: string | null,
    text: string
  ): LogRow => ({
    service,
    at,
    level: "info",
    component: service,
    event: "output",
    trace: null,
    fields: { msg: text },
    text,
    reason: null,
  })

  it("orders by time across files; an undated line sorts with the line before it", () => {
    const gate = [
      row("gate", "2026-12-01T10:00:03.000Z", "g3"),
      row("gate", "2026-12-01T10:00:01.000Z", "g1"),
    ]
    const core = [
      row("core", null, "c-after-2"),
      row("core", "2026-12-01T10:00:02.000Z", "c2"),
    ]
    const web = [row("web", null, "w")]
    expect(mergeLogs([gate, core, web]).map((r) => r.text)).toEqual([
      "g3",
      "c-after-2",
      "c2",
      "g1",
      "w",
    ])
  })
})

describe("parseDiagnostics", () => {
  const valid = {
    generatedAt: "2026-12-01T10:00:00.000Z",
    mode: "development",
    dirs: { stack: "/s", logs: "/l", gateData: "/g" },
    settings: [{ name: "EIDO_GATE_DATA_DIR", set: true }],
    probes: [
      {
        service: "gate",
        url: "http://127.0.0.1:8791/passkey/status",
        state: "up",
        status: 200,
        latencyMs: 3,
      },
    ],
    logs: [
      {
        service: "supervisor",
        file: "/l/supervisor.log",
        state: "ok",
        rows: [
          {
            service: "supervisor",
            at: "2026-12-01T09:59:59.000Z",
            level: "debug",
            component: "supervisor",
            event: "started",
            trace: TRACE,
            fields: { pid: 42, startStack: true, note: null, settings: "A,B" },
            text: "x",
            reason: null,
          },
        ],
      },
    ],
  }

  it("accepts the route's shape", () => {
    expect(parseDiagnostics(valid)).toEqual(valid)
  })

  it("refuses anything off-shape", () => {
    expect(parseDiagnostics(null)).toBeNull()
    expect(parseDiagnostics({ ...valid, mode: "production" })).toBeNull()
    expect(parseDiagnostics({ ...valid, dirs: { stack: "/s" } })).toBeNull()
    expect(
      parseDiagnostics({ ...valid, settings: [{ name: "X", set: "yes" }] })
    ).toBeNull()
    expect(
      parseDiagnostics({
        ...valid,
        probes: [{ ...valid.probes[0], status: "200" }],
      })
    ).toBeNull()
    expect(
      parseDiagnostics({
        ...valid,
        probes: [{ ...valid.probes[0], service: "web" }],
      })
    ).toBeNull()
    expect(
      parseDiagnostics({
        ...valid,
        logs: [{ ...valid.logs[0], state: "gone" }],
      })
    ).toBeNull()
    expect(parseDiagnostics({ ...valid, logs: "none" })).toBeNull()
    expect(parseDiagnostics({ ...valid, logs: [null] })).toBeNull()
    expect(
      parseDiagnostics({ ...valid, settings: ["EIDO_GATE_DATA_DIR"] })
    ).toBeNull()
    expect(parseDiagnostics({ ...valid, probes: [7] })).toBeNull()
    expect(
      parseDiagnostics({
        ...valid,
        probes: [{ ...valid.probes[0], state: "maybe" }],
      })
    ).toBeNull()
  })

  it.each([
    ["a null row", null],
    ["an unknown level", { level: "fatal" }],
    ["an unknown component", { component: "browser" }],
    ["a numeric time", { at: 5 }],
    ["a missing event", { event: null }],
    ["a missing text", { text: null }],
    ["a malformed trace", { trace: "has space" }],
    ["an unknown reason", { reason: "made_up" }],
    ["an object field", { fields: { route: { nested: 1 } } }],
    ["a non-finite field", { fields: { ms: Number.NaN } }],
    ["fields that are not an object", { fields: "route=/x" }],
  ])("refuses a row with %s", (_, bad) => {
    const base = valid.logs[0]?.rows[0]
    expect(
      parseDiagnostics({
        ...valid,
        logs: [
          {
            ...valid.logs[0],
            rows: [bad === null ? null : { ...base, ...bad }],
          },
        ],
      })
    ).toBeNull()
  })
})
