import { describe, expect, it } from "vitest"

import {
  isDeniedField,
  MAX_TEXT,
  redactFields,
  redactText,
  redactValue,
} from "./redact"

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

  it("replaces an email and a JWT with their markers", () => {
    expect(redactText(`login by a.person@example.test with ${JWT}`)).toBe(
      "login by [redacted-email] with [redacted-token]"
    )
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

  it("marks a URL it cannot parse", () => {
    expect(redactText("see http://[bad/x")).toBe("see [redacted-url]")
  })

  it("strips control characters and cuts long text", () => {
    expect(redactText("a\u0007b\u001b[31mc")).toBe("ab[31mc")
    const out = redactText("word ".repeat(200))
    expect(out.length).toBe(MAX_TEXT + 1)
    expect(out.endsWith("…")).toBe(true)
  })
})

describe("isDeniedField", () => {
  it("denies every listed name, in any case", () => {
    for (const name of [
      "token",
      "Secret",
      "authorization",
      "cookie",
      "password",
      "key",
      "code",
      "state",
      "body",
      "text",
      "snippet",
      "subject",
      "content",
    ])
      expect(isDeniedField(name)).toBe(true)
  })

  it("denies compound credential names by their last word", () => {
    expect(isDeniedField("accessToken")).toBe(true)
    expect(isDeniedField("api_key")).toBe(true)
    expect(isDeniedField("client-secret")).toBe(true)
  })

  it("keeps ids, codes of errors and counts readable", () => {
    expect(isDeniedField("errorCode")).toBe(false)
    expect(isDeniedField("healthState")).toBe(false)
    expect(isDeniedField("tokens")).toBe(false)
    expect(isDeniedField("keychain")).toBe(false)
    expect(isDeniedField("route")).toBe(false)
  })
})

describe("redactValue and redactFields", () => {
  it("replaces a denied field whatever its value", () => {
    expect(redactValue("subject", "Quarterly plan")).toBe("[redacted]")
    expect(redactValue("code", 1234)).toBe("[redacted]")
  })

  it("redacts strings, keeps primitives, and refuses objects", () => {
    expect(
      redactFields({
        route: "/x?token=abc",
        status: 200,
        ok: true,
        missing: null,
        skipped: undefined,
        ms: Number.NaN,
        mail: { from: "a@example.test" },
        error: `TypeError for b.person@example.test`,
      })
    ).toEqual({
      route: "/x",
      status: 200,
      ok: true,
      missing: null,
      ms: null,
      mail: "[redacted]",
      error: "TypeError for [redacted-email]",
    })
  })
})
