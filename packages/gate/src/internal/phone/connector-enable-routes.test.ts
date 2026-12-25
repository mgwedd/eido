import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  validateGateConnectorSettings,
  validateGateControlPrepared,
  validateGateLoginOptions,
} from "@eido/schemas"
import type { GateControlPrepared } from "@eido/schemas"
import type { ConnectorProbe } from "../connector-connect"
import type { GateRequest, Handler, Reply } from "../http"
import { PHONE_ROUTES, phoneHandler } from "../phone-routes"
import type { PhoneState } from "../phone-routes"
import {
  assertion,
  auditRows,
  controlAuthorization,
  MAIL_OPS,
  manifest,
  setup,
  testAuthenticator,
  WEBAUTHN,
} from "../test-fixtures"
import type { Setup, TestAuthenticator } from "../test-fixtures"

const HOST = "gate.example.invalid"
const START = new Date("2026-12-01T08:00:00.000Z")

let s: Setup
let state: PhoneState
let auth: TestAuthenticator
let handler: Handler
let thingsProbe: ReturnType<typeof vi.fn<ConnectorProbe>>

beforeEach(() => {
  // Things and Apple are not pinned: connect pins them from their reviewed manifests.
  s = setup([manifest("gmail", MAIL_OPS)])
  auth = testAuthenticator()
  thingsProbe = vi.fn<ConnectorProbe>(() => Promise.resolve("ok"))
  state = {
    db: s.db,
    policy: s.policy,
    webAuthn: WEBAUTHN,
    probes: {
      things: thingsProbe,
      "apple-eventkit": () => Promise.resolve("unavailable"),
    },
    reviewedManifest: (connector) =>
      connector === "gmail" ? undefined : manifest(connector, MAIL_OPS),
  }
  handler = phoneHandler({
    gate: () => state,
    allowedHosts: [HOST],
    basePath: "",
    now: () => START,
  })
  s.db
    .prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
    )
    .run(auth.credentialId, auth.publicKey, START.toISOString())
})
afterEach(() => s.cleanup())

function call(
  path: string,
  options: { cookie?: string; body?: unknown; method?: string } = {}
): Promise<Reply> {
  const request: GateRequest = {
    method: options.method ?? "POST",
    path,
    query: new URLSearchParams(),
    headers: {
      host: HOST,
      contentType: "application/json",
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    },
    body: () =>
      Promise.resolve({
        ok: true,
        text: options.body === undefined ? "" : JSON.stringify(options.body),
      }),
  }
  return Promise.resolve(handler(request))
}

const code = (reply: Reply): unknown =>
  typeof reply.body === "object" && reply.body !== null && "code" in reply.body
    ? reply.body.code
    : undefined

async function signIn(): Promise<string> {
  const options = validateGateLoginOptions(
    (await call("/auth/login/options")).body
  )
  if (!options.ok) throw new Error("login options do not match the schema")
  const reply = await call("/auth/login", {
    body: { assertion: assertion(auth, options.value.challenge) },
  })
  const rawCookie = reply.headers?.["set-cookie"]
  const first = typeof rawCookie === "string" ? rawCookie : rawCookie?.[0]
  if (typeof first !== "string") throw new Error("login refused")
  return first.split(";")[0] ?? ""
}

async function prepare(
  name: string,
  cookie: string
): Promise<GateControlPrepared> {
  const reply = await call(`/admin/connectors/${name}/connect/prepare`, {
    cookie,
  })
  expect(reply.status).toBe(200)
  const parsed = validateGateControlPrepared(reply.body)
  if (!parsed.ok) throw new Error("the ceremony does not match the schema")
  return parsed.value
}

function enabled(name: string): unknown {
  return s.db
    .prepare("SELECT enabled FROM connectors WHERE name = ?")
    .get(name)?.["enabled"]
}

const tierOf = (path: string) =>
  PHONE_ROUTES.find((route) => route.path === path)?.tier

describe("connect a connector with no credential (#1248)", () => {
  it("prepares with a session and connects only with a signature", async () => {
    expect(
      [
        "/admin/connectors/:id/connect/prepare",
        "/admin/connectors/:id/connect",
      ].map(tierOf)
    ).toEqual(["session", "signed"])
    const anonymous = await call("/admin/connectors/things/connect/prepare")
    expect([anonymous.status, code(anonymous)]).toEqual([
      401,
      "unauthenticated",
    ])
  })

  it("signs the action and connector, then pins, turns on, checks and audits Things", async () => {
    const cookie = await signIn()
    const ceremony = await prepare("things", cookie)
    expect([ceremony.purpose, ceremony.target]).toEqual([
      "policy.set",
      "connector_enable:things",
    ])
    expect(JSON.parse(ceremony.payload)).toEqual({
      action: "connector.enable",
      connector: "things",
    })
    expect(enabled("things")).toBeUndefined()
    const reply = await call("/admin/connectors/things/connect", {
      cookie,
      body: { approval: controlAuthorization(s.db, ceremony).request },
    })
    expect([reply.status, reply.body]).toEqual([
      200,
      {
        connectors: [
          { name: "things", health: "healthy", consecutiveFailures: 0 },
        ],
      },
    ])
    expect(thingsProbe).toHaveBeenCalledTimes(1)
    expect(enabled("things")).toBe(1)
    expect(
      auditRows(s.db)
        .filter((row) => row.target === "things")
        .map((row) => [row.actor, row.action])
    ).toEqual([
      ["owner", "connector.enable"],
      ["gate", "connector.pinned"],
      ["owner", "connector.connected"],
    ])
  })

  it("reports Apple's failed check as its health", async () => {
    const cookie = await signIn()
    const ceremony = await prepare("apple-eventkit", cookie)
    const reply = await call("/admin/connectors/apple-eventkit/connect", {
      cookie,
      body: { approval: controlAuthorization(s.db, ceremony).request },
    })
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({
      connectors: [
        {
          name: "apple-eventkit",
          consecutiveFailures: 1,
          lastError: "unavailable",
        },
      ],
    })
  })

  it("refuses a connector that takes a credential, at both steps", async () => {
    const cookie = await signIn()
    const before = auditRows(s.db).length
    const prepared = await call("/admin/connectors/gmail/connect/prepare", {
      cookie,
    })
    expect([prepared.status, code(prepared)]).toEqual([404, "not_found"])
    const ceremony = await prepare("things", cookie)
    const reply = await call("/admin/connectors/gmail/connect", {
      cookie,
      body: { approval: controlAuthorization(s.db, ceremony).request },
    })
    expect([reply.status, code(reply)]).toEqual([404, "not_found"])
    expect(auditRows(s.db).length).toBe(before)
  })

  it("refuses an approval signed for the other connector", async () => {
    const cookie = await signIn()
    const ceremony = await prepare("things", cookie)
    const reply = await call("/admin/connectors/apple-eventkit/connect", {
      cookie,
      body: { approval: controlAuthorization(s.db, ceremony).request },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(enabled("apple-eventkit")).toBeUndefined()
  })

  it("refuses a forged signature and a body that is not an approval, and changes nothing", async () => {
    const cookie = await signIn()
    const ceremony = await prepare("things", cookie)
    const malformed = await call("/admin/connectors/things/connect", {
      cookie,
      body: { approval: { id: ceremony.id, nonce: ceremony.nonce } },
    })
    expect([malformed.status, code(malformed)]).toEqual([
      400,
      "invalid_request",
    ])
    const signed = controlAuthorization(s.db, ceremony).request
    if (typeof signed !== "object" || signed === null)
      throw new Error("no approval")
    const forged = await call("/admin/connectors/things/connect", {
      cookie,
      body: { approval: { ...signed, nonce: "A".repeat(43) } },
    })
    expect([forged.status, code(forged)]).toEqual([403, "verification_failed"])
    expect(thingsProbe).not.toHaveBeenCalled()
    expect(enabled("things")).toBeUndefined()
    expect(auditRows(s.db).filter((row) => row.target === "things")).toEqual([])
  })

  it("refuses to replay a consumed approval", async () => {
    const cookie = await signIn()
    const ceremony = await prepare("things", cookie)
    const approval = controlAuthorization(s.db, ceremony).request
    const first = await call("/admin/connectors/things/connect", {
      cookie,
      body: { approval },
    })
    expect(first.status).toBe(200)
    const again = await call("/admin/connectors/things/connect", {
      cookie,
      body: { approval },
    })
    expect([again.status, code(again)]).toEqual([403, "verification_failed"])
    expect(thingsProbe).toHaveBeenCalledTimes(1)
  })

  it("answers 503 when the gate has no probe for the connector", async () => {
    state = { ...state, probes: {} }
    const cookie = await signIn()
    const ceremony = await prepare("things", cookie)
    const reply = await call("/admin/connectors/things/connect", {
      cookie,
      body: { approval: controlAuthorization(s.db, ceremony).request },
    })
    expect([reply.status, code(reply)]).toEqual([503, "unavailable"])
    expect(enabled("things")).toBeUndefined()
  })

  it("keeps a drift-disabled connector off", async () => {
    s.db.close()
    s = setup([manifest("things", MAIL_OPS)])
    state = { ...state, db: s.db, policy: s.policy }
    s.db
      .prepare(
        "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
      )
      .run(auth.credentialId, auth.publicKey, START.toISOString())
    s.db
      .prepare(
        "UPDATE connectors SET enabled = 0, last_error = 'manifest_drift' WHERE name = 'things'"
      )
      .run()
    const cookie = await signIn()
    const ceremony = await prepare("things", cookie)
    const reply = await call("/admin/connectors/things/connect", {
      cookie,
      body: { approval: controlAuthorization(s.db, ceremony).request },
    })
    expect([reply.status, code(reply)]).toEqual([403, "forbidden"])
    expect(thingsProbe).not.toHaveBeenCalled()
    expect(enabled("things")).toBe(0)
  })
})

describe("the Messages reader state on /connector-settings (#1248)", () => {
  async function settings(): Promise<unknown> {
    const cookie = await signIn()
    const reply = await call("/connector-settings", { cookie, method: "GET" })
    expect(reply.status).toBe(200)
    const parsed = validateGateConnectorSettings(reply.body)
    if (!parsed.ok) throw new Error("settings do not match the schema")
    return parsed.value.messagesReader
  }

  const reader = (
    status: () => Promise<{ buildSha256: string; fullDiskAccess: boolean }>
  ): PhoneState["messages"] => ({
    status,
    conversations: () => Promise.reject(new Error("not used")),
    sync: () => Promise.reject(new Error("not used")),
    present: () => Promise.reject(new Error("not used")),
    tail: () => Promise.reject(new Error("not used")),
    names: () => Promise.reject(new Error("not used")),
    askContacts: () => Promise.reject(new Error("not used")),
  })

  it("is not_configured without a reader", async () => {
    expect(await settings()).toBe("not_configured")
  })

  it("is ready when the reader opens chat.db", async () => {
    state = {
      ...state,
      messages: reader(() =>
        Promise.resolve({ buildSha256: "c".repeat(64), fullDiskAccess: true })
      ),
    }
    expect(await settings()).toBe("ready")
  })
})

describe("the Messages setup routes on the phone listener", () => {
  it("need a session, and answer the setup state with one", async () => {
    const calls = [
      ["GET", "/messages/setup"],
      ["POST", "/messages/setup/contacts"],
      ["POST", "/messages/setup/sending"],
    ] as const
    expect(calls.map(([, path]) => tierOf(path))).toEqual([
      "session",
      "session",
      "session",
    ])
    let checks = 0
    state = {
      ...state,
      messagesSendingCheck: () => {
        checks += 1
        return Promise.resolve()
      },
    }
    for (const [method, path] of calls)
      expect((await call(path, { method, body: {} })).status).toBe(401)
    expect(checks).toBe(0)
    const cookie = await signIn()
    for (const [method, path] of calls) {
      const reply = await call(path, { method, cookie, body: {} })
      expect(reply.status).toBe(200)
      expect(reply.body).toMatchObject({
        reader: "not_installed",
        sending: "not_checked",
      })
    }
    expect(checks).toBe(1)
  })
})
