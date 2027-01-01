import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { GateConnectorHealth } from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import {
  CALENDAR_OPS,
  MAIL_OPS,
  manifest,
  setup,
  THINGS_OPS,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import {
  CONNECTION_CHECKS,
  connectionFact,
  connectionFacts,
} from "./connections"

type Row = GateConnectorHealth["connectors"][number]
const NOW = Date.parse("2027-03-01T12:00:00Z")

const row = (name: string, more: Partial<Row> = {}): Row => ({
  name,
  health: "healthy",
  consecutiveFailures: 0,
  ...more,
})
const ON = { enabled: true, drifted: false }

describe("connectionFact", () => {
  it.each([
    ["healthy", {}, "healthy"],
    ["degraded", { lastError: "unavailable" }, "retrying"],
    ["open", { lastError: "unavailable" }, "not-answering"],
    ["degraded", { lastError: "unreachable" }, "offline"],
    ["open", { lastError: "unreachable" }, "offline"],
    ["degraded", { lastError: "rate_limited" }, "slowed"],
    ["degraded", { lastError: "Daily limit" }, "daily-limit"],
    ["healthy", { unavailable: "session_unavailable" }, "signed-out"],
  ] as const)("%s with %o is %s", (health, more, code) => {
    expect(
      connectionFact("drive", row("drive", { health, ...more }), ON)
    ).toEqual({
      check: "google-drive.connection",
      code,
    })
  })

  it("is off when it was never connected", () => {
    expect(connectionFact("things", undefined, ON).code).toBe("off")
  })

  it("tells a refusal, a changed manifest and a plain stop apart once it is off", () => {
    const refused = row("drive", { health: "open", lastError: "auth_failed" })
    const off = { enabled: false, drifted: false }
    expect(connectionFact("drive", refused, off).code).toBe("refused")
    expect(connectionFact("drive", row("drive"), off).code).toBe("turned-off")
    expect(
      connectionFact("drive", refused, { enabled: false, drifted: true }).code
    ).toBe("changed")
  })

  it("names which of Gmail's two sign-ins Google ended, and only Gmail's", () => {
    const refused = { health: "open", lastError: "auth_failed" } as const
    const off = { enabled: false, drifted: false }
    expect(
      connectionFact("gmail", row("gmail", refused), {
        ...off,
        revoked: "read",
      }).code
    ).toBe("reading-refused")
    expect(
      connectionFact("gmail", row("gmail", refused), {
        ...off,
        revoked: "write",
      }).code
    ).toBe("writing-refused")
    expect(connectionFact("gmail", row("gmail", refused), off).code).toBe(
      "refused"
    )
    expect(
      connectionFact("drive", row("drive", refused), {
        ...off,
        revoked: "read",
      }).code
    ).toBe("refused")
  })

  it("says that a newer manifest waits only while the connection works", () => {
    const more = { ...ON, review: true }
    expect(connectionFact("things", row("things"), more).code).toBe("review")
    expect(
      connectionFact("things", row("things", { health: "degraded" }), more).code
    ).toBe("retrying")
  })

  it("says Bridge's certificate changed only when it was seen to", () => {
    const failed = row("proton-mail", {
      health: "degraded",
      lastError: "handshake_failed",
    })
    expect(
      connectionFact("proton-mail", failed, { ...ON, certificateChanged: true })
        .code
    ).toBe("certificate-changed")
    expect(
      connectionFact("proton-mail", failed, {
        ...ON,
        certificateChanged: false,
      }).code
    ).toBe("retrying")
  })

  it("says what SimpleFIN and Things need", () => {
    expect(
      connectionFact(
        "simplefin",
        row("simplefin", { health: "open", lastError: "payment_required" }),
        ON
      ).code
    ).toBe("payment-due")
    const things = (
      health: Row["health"],
      lastError: string,
      answered = true
    ) =>
      connectionFact("things", row("things", { health, lastError }), {
        ...ON,
        answered,
      }).code
    expect(things("open", "not_open")).toBe("not-open")
    // Things was closed a moment ago; the next read may open well.
    expect(things("degraded", "not_open")).toBe("retrying")
    // The first call hangs behind macOS's question on the Mac's screen.
    expect(things("degraded", "timeout", false)).toBe("not-answering")
    expect(things("degraded", "timeout")).toBe("retrying")
  })
})

describe("connectionFacts", () => {
  let s: Setup
  beforeEach(() => {
    s = setup([
      manifest("gmail", MAIL_OPS),
      manifest("things", THINGS_OPS),
      manifest("apple-eventkit", CALENDAR_OPS),
    ])
  })
  afterEach(() => {
    s.cleanup()
  })

  const codes = (more: object = {}) =>
    Object.fromEntries(
      connectionFacts({ db: s.db, now: NOW, ...more }).map((f) => [
        f.check,
        f.code,
      ])
    )
  const refuse = (name: string) =>
    s.db
      .prepare(
        "UPDATE connectors SET enabled = 0, health = 'open', last_error = 'auth_failed' WHERE name = ?"
      )
      .run(name)
  const revoke = (client: string) =>
    append(s.db, {
      actor: "system",
      action: "grant_revoked",
      target: "gmail",
      detailHash: payloadHash({ errorClass: "invalid_grant", client }),
    })

  it("answers for every connection but the folders, which speak for themselves", () => {
    expect(codes()).toEqual({
      "gmail.connection": "healthy",
      "google-drive.connection": "off",
      "proton-mail.connection": "off",
      "proton-calendar.connection": "off",
      "things.connection": "healthy",
      "apple.connection": "healthy",
      "messages.connection": "off",
      "simplefin.connection": "off",
    })
    expect(Object.keys(CONNECTION_CHECKS)).toHaveLength(9)
  })

  it("reads from the activity log which Gmail sign-in ended, the last one counting", () => {
    refuse("gmail")
    expect(codes()["gmail.connection"]).toBe("refused")
    revoke("write")
    expect(codes()["gmail.connection"]).toBe("writing-refused")
    revoke("read")
    expect(codes()["gmail.connection"]).toBe("reading-refused")
  })

  it("does not blame an old refusal for a connector that is on again", () => {
    revoke("read")
    expect(codes()["gmail.connection"]).toBe("healthy")
  })

  it("says a newer reviewed manifest waits for the owner", () => {
    const newer = manifest("things", THINGS_OPS, 2)
    expect(
      codes({
        reviewed: (name: string) => (name === "things" ? newer : undefined),
      })["things.connection"]
    ).toBe("review")
  })

  it("knows Things from before when it has answered once", () => {
    const hang = () =>
      s.db
        .prepare(
          "UPDATE connectors SET health = 'degraded', last_error = 'timeout' WHERE name = 'things'"
        )
        .run()
    hang()
    s.db
      .prepare(
        "UPDATE connectors SET last_success_at = NULL WHERE name = 'things'"
      )
      .run()
    expect(codes()["things.connection"]).toBe("not-answering")
    s.db
      .prepare(
        "UPDATE connectors SET last_success_at = '2027-02-01T00:00:00Z' WHERE name = 'things'"
      )
      .run()
    expect(codes()["things.connection"]).toBe("retrying")
  })
})
