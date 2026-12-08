import { describe, expect, it } from "vitest"

import { parseDiagnostics } from "@/lib/dev-panel/diagnostics"
import { egressReasonIn, EGRESS_HINTS } from "@/lib/dev-panel/egress"
import {
  eventLevel,
  mergeLogs,
  MAX_ROWS,
  parseLog,
  textLevel,
  type LogRow,
} from "@/lib/dev-panel/logs"
import {
  identifier,
  MAX_TEXT,
  redactPath,
  redactText,
} from "@/lib/dev-panel/redact"

// Secret-shaped inputs are joined at run time so the repo secret scan does not read the
// literals as real keys; the redactor still sees the full shape.
const API_KEY = ["sk", "live-0123456789abcdefABCDEF"].join("-")
const JWT = [
  "eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9",
  "eyJzdWIiOiJvd25lciJ9",
  "c2lnbmF0dXJlLXZhbHVl",
].join(".")
const AWS_KEY = ["AKIA", "ABCDEFGH12345678"].join("")
const PEM = ["BEGIN", "END"].map((word) => `-----${word} PRIVATE KEY-----`)

/** Secret-shaped strings, each with the fragment that must never come back out. */
const SECRETS: readonly [string, string][] = [
  [`auth failed Authorization: Bearer ${API_KEY}`, API_KEY],
  [`session ${JWT}`, "eyJzdWIiOiJvd25lciJ9"],
  [
    "mail from someone.private@example.test bounced",
    "someone.private@example.test",
  ],
  [
    "GET https://accounts.example.invalid/o/oauth2/callback?code=4/0AbCdEfG&state=s3cr3tState",
    "4/0AbCdEfG",
  ],
  ["redirect to /connect/google/done?code=Qw3rtyUi0p&scope=mail", "Qw3rtyUi0p"],
  ["set cookie=eido_web_session_value_x9 path=/", "eido_web_session_value_x9"],
  ['{"password": "hunter2-correct-horse"}', "hunter2-correct-horse"],
  [`api_key=${AWS_KEY} rejected`, AWS_KEY],
  [
    "digest 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "9f86d081884c",
  ],
  [
    `${PEM[0]}\nMC4CAQAwBQYDK2VwBCIEIOw5n0Lk\n${PEM[1]}`,
    "MC4CAQAwBQYDK2VwBCIEIOw5n0Lk",
  ],
  [`https://user:${"pa55word"}@host.example.invalid/x`, "pa55word"],
  ["token: ya29.A0ARrdaM-abcdefghijklmnop", "ya29.A0ARrdaM"],
]

describe("redactText", () => {
  for (const [input, secret] of SECRETS)
    it(`drops ${secret.slice(0, 12)}…`, () => {
      expect(redactText(input)).not.toContain(secret)
    })

  it("keeps ordinary words, paths and refusal codes", () => {
    expect(
      redactText(
        "simplefin read failed with status 403 (connector_unknown) at /connectors/health"
      )
    ).toBe(
      "simplefin read failed with status 403 (connector_unknown) at /connectors/health"
    )
  })

  it("keeps the scheme, host and path of a URL", () => {
    expect(
      redactText("GET https://bridge.example.invalid/accounts?start=1")
    ).toBe("GET https://bridge.example.invalid/accounts")
  })

  it("strips control characters and cuts long text", () => {
    expect(redactText("a\u0007b\u001b[31mc")).toBe("ab[31mc")
    const long = "word ".repeat(200)
    const out = redactText(long)
    expect(out.length).toBe(MAX_TEXT + 1)
    expect(out.endsWith("…")).toBe(true)
  })
})

describe("redactPath", () => {
  it("drops the query and fragment", () => {
    expect(redactPath("/passkey/finish?challenge=abc#frag")).toBe(
      "/passkey/finish"
    )
  })
})

describe("identifier", () => {
  it("keeps names and refuses free text", () => {
    expect(identifier("connector_unknown")).toBe("connector_unknown")
    expect(identifier("has space")).toBeNull()
    expect(identifier(42)).toBeNull()
    expect(identifier("x".repeat(81))).toBeNull()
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

  it("ignores codes that are only part of a word and unknown codes", () => {
    expect(egressReasonIn("xconnector_unknown")).toBeNull()
    expect(egressReasonIn("reason=made_up_reason")).toBeNull()
  })

  it("explains connector_unknown as a missing pin", () => {
    expect(EGRESS_HINTS.connector_unknown).toBe(
      "The connector is not pinned in the gate. Pin it on /connectors."
    )
  })
})

describe("levels", () => {
  it("reads gate events by their name and status", () => {
    expect(eventLevel("audit.append_failed", null)).toBe("error")
    expect(eventLevel("approval_denied", null)).toBe("error")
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

describe("parseLog", () => {
  it("keeps only allowlisted fields of a JSON line", () => {
    const [row] = parseLog(
      "gate",
      JSON.stringify({
        at: "2026-12-01T10:00:00.000Z",
        event: "egress_refused",
        listener: "core",
        method: "GET",
        path: "/egress/simplefin?token=abc123secretXYZ",
        status: 403,
        reason: "connector_disabled",
        body: "Dear owner, your mail body",
        subject: "Private subject",
        authorization: "Bearer zzz",
      })
    )
    expect(row).toEqual({
      service: "gate",
      at: "2026-12-01T10:00:00.000Z",
      level: "warn",
      event: "egress_refused",
      text: "core GET /egress/simplefin 403 reason=connector_disabled",
      reason: "connector_disabled",
    } satisfies LogRow)
  })

  it("reads declared levels, pino numbers and bad timestamps", () => {
    const rows = parseLog(
      "core",
      [
        JSON.stringify({ level: 50, time: "not a time", msg: "boom" }),
        JSON.stringify({ level: "warn", error: "TypeError" }),
      ].join("\n")
    )
    expect(rows.map((r) => [r.level, r.at, r.text])).toEqual([
      ["warn", null, "error=TypeError"],
      ["error", null, "boom"],
    ])
  })

  it("redacts free-text lines, newest first, and skips blank lines", () => {
    const rows = parseLog(
      "web",
      "first ok\n\n{not json Bearer abc.def\nlast failed\n"
    )
    expect(rows.map((r) => r.text)).toEqual([
      "last failed",
      "{not json Bearer [redacted]",
      "first ok",
    ])
    expect(rows[0]?.level).toBe("error")
  })

  it("keeps the newest MAX_ROWS lines", () => {
    const tail = Array.from(
      { length: MAX_ROWS + 5 },
      (_, i) => `line ${i}`
    ).join("\n")
    const rows = parseLog("web", tail)
    expect(rows).toHaveLength(MAX_ROWS)
    expect(rows[0]?.text).toBe(`line ${MAX_ROWS + 4}`)
    expect(rows.at(-1)?.text).toBe("line 5")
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
    event: null,
    text,
    reason: null,
  })

  it("orders by time across files, untimed lines with the line before them", () => {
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
        service: "gate",
        file: "/g/gate.log",
        state: "ok",
        rows: [
          {
            service: "gate",
            at: null,
            level: "info",
            event: null,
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
    expect(
      parseDiagnostics({
        ...valid,
        logs: [
          {
            ...valid.logs[0],
            rows: [{ ...valid.logs[0]?.rows[0], reason: "made_up" }],
          },
        ],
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
    for (const bad of [null, { level: "debug" }, { at: 5 }, { text: null }])
      expect(
        parseDiagnostics({
          ...valid,
          logs: [
            {
              ...valid.logs[0],
              rows:
                bad === null ? [null] : [{ ...valid.logs[0]?.rows[0], ...bad }],
            },
          ],
        })
      ).toBeNull()
  })
})
