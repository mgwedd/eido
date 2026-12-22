import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  validateGateControlPrepared,
  validateGateInferenceCapabilities,
  validateGateInferenceKeySaved,
  validateGateLoginOptions,
} from "@eido/schemas"
import type { GateControlPrepared, InferenceVendor } from "@eido/schemas"
import type { GateRequest, Handler, Reply } from "./http"
import { KeychainLockedError } from "./vault/vault"
import { vendorKeyEntry } from "./inference/vendor-key"
import { phoneHandler } from "./phone-routes"
import type { PhoneState } from "./phone-routes"
import {
  assertion,
  auditRows,
  controlAuthorization,
  loggedText,
  setup,
  testAuthenticator,
  WEBAUTHN,
} from "./test-fixtures"
import type { Setup, TestAuthenticator } from "./test-fixtures"
import { InMemoryVault } from "./vault/vault"

// The vendor key routes on the phone listener (#1075, ADR 0012): the control listener's handlers
// behind the passkey session. Their ceremony and refusals are tested next to the handlers
// (inference/vendor-key.test.ts); here each route is driven through the phone listener, with a
// session, to prove it is registered, gated and keeps the key out of every reply and log.

const HOST = "gate.example.invalid"
const START = new Date("2026-12-06T08:00:00.000Z")

// Synthetic keys only.
const KEY = "fake-vendor-key-1075-a"
const OTHER_KEY = "fake-vendor-key-1075-b"

let s: Setup
let state: PhoneState
let vault: InMemoryVault
let auth: TestAuthenticator
let handler: Handler
let consoleText: string[]

beforeEach(() => {
  s = setup([])
  vault = new InMemoryVault()
  auth = testAuthenticator()
  state = { db: s.db, policy: s.policy, webAuthn: WEBAUTHN, vault }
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
  consoleText = []
  for (const method of ["debug", "error", "info", "log", "warn"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleText.push(JSON.stringify(args))
    })
  }
})
afterEach(() => {
  vi.restoreAllMocks()
  s.cleanup()
})

function call(
  path: string,
  options: {
    cookie?: string
    body?: unknown
    raw?: string
    method?: string
  } = {}
): Promise<Reply> {
  const text =
    options.raw ??
    (options.body === undefined ? "" : JSON.stringify(options.body))
  const request: GateRequest = {
    method: options.method ?? "POST",
    path,
    query: new URLSearchParams(),
    headers: {
      host: HOST,
      contentType: "application/json",
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    },
    body: () => Promise.resolve({ ok: true, text }),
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
  cookie: string,
  vendor: InferenceVendor,
  action: "set" | "remove"
): Promise<GateControlPrepared> {
  const reply = await call("/inference/keys/prepare", {
    cookie,
    body: { vendor, action },
  })
  const parsed = validateGateControlPrepared(reply.body)
  if (!parsed.ok) throw new Error(`prepare refused: ${JSON.stringify(reply)}`)
  return parsed.value
}

/** The authorization the owner's device returns for a prepared ceremony. */
const sign = (ceremony: GateControlPrepared) =>
  controlAuthorization(s.db, ceremony).request

/** The same authorization with its nonce replaced, so the ceremony no longer matches. */
function forged(authorization: unknown): unknown {
  if (typeof authorization !== "object" || authorization === null)
    throw new Error("the fixture authorization is not an object")
  return { ...authorization, nonce: "A".repeat(43) }
}

const stored = (vendor: InferenceVendor) => vault.get(vendorKeyEntry(vendor))

/** Everything a key could leak into: the reply, the audit log, the approvals, the console. */
function leaks(reply: Reply, key: string): boolean {
  const places = [
    JSON.stringify(reply),
    loggedText(s.db),
    JSON.stringify(s.db.prepare("SELECT * FROM control_approvals").all()),
    ...consoleText,
  ]
  return places.some((text) => text.includes(key))
}

describe("POST /inference/keys/prepare on the phone listener", () => {
  it("is refused without a session", async () => {
    const reply = await call("/inference/keys/prepare", {
      body: { vendor: "openai", action: "set" },
    })
    expect([reply.status, code(reply)]).toEqual([401, "unauthenticated"])
  })

  it("returns the ceremony the passkey signs, naming the action and vendor", async () => {
    const ceremony = await prepare(await signIn(), "openai", "set")
    expect(ceremony.target).toBe("inference_key:openai")
    expect(JSON.parse(ceremony.payload)).toEqual({
      action: "inference.key.set",
      vendor: "openai",
    })
  })

  it("puts the paid-tier notice in what the owner signs for a Gemini key", async () => {
    const ceremony = await prepare(await signIn(), "gemini", "set")
    expect(JSON.parse(ceremony.payload)).toEqual({
      action: "inference.key.set",
      vendor: "gemini",
      notice: "use a billing-enabled (paid tier) key",
    })
  })

  it("refuses an unknown vendor and a body that is not JSON", async () => {
    const cookie = await signIn()
    const unknown = await call("/inference/keys/prepare", {
      cookie,
      body: { vendor: "mistral", action: "set" },
    })
    const notJson = await call("/inference/keys/prepare", {
      cookie,
      raw: "{nope",
    })
    expect([unknown.status, code(unknown)]).toEqual([400, "invalid_request"])
    expect([notJson.status, code(notJson)]).toEqual([400, "invalid_request"])
  })
})

describe("POST /inference/keys/set on the phone listener", () => {
  it("is refused without a session and stores nothing", async () => {
    const cookie = await signIn()
    const authorization = sign(await prepare(cookie, "anthropic", "set"))
    const reply = await call("/inference/keys/set", {
      body: { vendor: "anthropic", key: KEY, authorization },
    })
    expect([reply.status, code(reply)]).toEqual([401, "unauthenticated"])
    expect(await stored("anthropic")).toBeUndefined()
    expect(leaks(reply, KEY)).toBe(false)
  })

  it("stores the key under the signed ceremony, audits it, and never returns or logs it", async () => {
    const cookie = await signIn()
    const authorization = sign(await prepare(cookie, "anthropic", "set"))
    const reply = await call("/inference/keys/set", {
      cookie,
      body: { vendor: "anthropic", key: KEY, authorization },
    })
    expect(reply.status).toBe(200)
    expect(validateGateInferenceKeySaved(reply.body)).toEqual({
      ok: true,
      value: { vendor: "anthropic", action: "set" },
    })
    expect(await stored("anthropic")).toBe(KEY)
    expect(await stored("openai")).toBeUndefined()
    expect(
      auditRows(s.db).filter((row) => row.action === "inference.key.set")
    ).toMatchObject([{ actor: "owner", target: "anthropic" }])
    expect(leaks(reply, KEY)).toBe(false)
  })

  it("refuses a request with no owner assertion and stores nothing", async () => {
    const reply = await call("/inference/keys/set", {
      cookie: await signIn(),
      body: { vendor: "anthropic", key: KEY },
    })
    expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
    expect(await stored("anthropic")).toBeUndefined()
    expect(leaks(reply, KEY)).toBe(false)
  })

  it("refuses an assertion that does not verify and stores nothing", async () => {
    const cookie = await signIn()
    const authorization = sign(await prepare(cookie, "anthropic", "set"))
    const reply = await call("/inference/keys/set", {
      cookie,
      body: {
        vendor: "anthropic",
        key: KEY,
        authorization: forged(authorization),
      },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(await stored("anthropic")).toBeUndefined()
    expect(
      auditRows(s.db).filter((row) => row.action === "inference.key.set")
    ).toEqual([])
    expect(leaks(reply, KEY)).toBe(false)
  })

  it("refuses a ceremony signed for another vendor", async () => {
    const cookie = await signIn()
    const authorization = sign(await prepare(cookie, "anthropic", "set"))
    const reply = await call("/inference/keys/set", {
      cookie,
      body: { vendor: "openai", key: KEY, authorization },
    })
    expect(code(reply)).toBe("verification_failed")
    expect(await stored("openai")).toBeUndefined()
    expect(await stored("anthropic")).toBeUndefined()
  })

  it("refuses one signature used twice and keeps the first key", async () => {
    const cookie = await signIn()
    const authorization = sign(await prepare(cookie, "gemini", "set"))
    const first = await call("/inference/keys/set", {
      cookie,
      body: { vendor: "gemini", key: KEY, authorization },
    })
    const replay = await call("/inference/keys/set", {
      cookie,
      body: { vendor: "gemini", key: OTHER_KEY, authorization },
    })
    expect([first.status, code(replay)]).toEqual([200, "verification_failed"])
    expect(await stored("gemini")).toBe(KEY)
    expect(leaks(replay, OTHER_KEY)).toBe(false)
  })

  it("answers 503 when the gate has no vault, without leaking the key", async () => {
    const cookie = await signIn()
    const authorization = sign(await prepare(cookie, "openai", "set"))
    state = { ...state, vault: undefined }
    const reply = await call("/inference/keys/set", {
      cookie,
      body: { vendor: "openai", key: KEY, authorization },
    })
    expect([reply.status, code(reply)]).toEqual([503, "unavailable"])
    expect(leaks(reply, KEY)).toBe(false)
  })
})

describe("POST /inference/keys/remove on the phone listener", () => {
  beforeEach(async () => {
    await vault.set(vendorKeyEntry("openai"), KEY)
  })

  it("is refused without a session and keeps the key", async () => {
    const cookie = await signIn()
    const authorization = sign(await prepare(cookie, "openai", "remove"))
    const reply = await call("/inference/keys/remove", {
      body: { vendor: "openai", authorization },
    })
    expect([reply.status, code(reply)]).toEqual([401, "unauthenticated"])
    expect(await stored("openai")).toBe(KEY)
  })

  it("deletes the key under the signed ceremony and audits it", async () => {
    const cookie = await signIn()
    const authorization = sign(await prepare(cookie, "openai", "remove"))
    const reply = await call("/inference/keys/remove", {
      cookie,
      body: { vendor: "openai", authorization },
    })
    expect(validateGateInferenceKeySaved(reply.body)).toEqual({
      ok: true,
      value: { vendor: "openai", action: "remove" },
    })
    expect(await stored("openai")).toBeUndefined()
    expect(
      auditRows(s.db).filter((row) => row.action === "inference.key.remove")
    ).toMatchObject([{ actor: "owner", target: "openai" }])
    expect(leaks(reply, KEY)).toBe(false)
  })

  it("refuses a request with no owner assertion and keeps the key", async () => {
    const reply = await call("/inference/keys/remove", {
      cookie: await signIn(),
      body: { vendor: "openai" },
    })
    expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
    expect(await stored("openai")).toBe(KEY)
  })

  it("refuses an assertion that does not verify and keeps the key", async () => {
    const cookie = await signIn()
    const authorization = sign(await prepare(cookie, "openai", "remove"))
    const reply = await call("/inference/keys/remove", {
      cookie,
      body: { vendor: "openai", authorization: forged(authorization) },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(await stored("openai")).toBe(KEY)
    expect(leaks(reply, KEY)).toBe(false)
  })

  it("refuses a set ceremony used to remove a key", async () => {
    const cookie = await signIn()
    const authorization = sign(await prepare(cookie, "openai", "set"))
    const reply = await call("/inference/keys/remove", {
      cookie,
      body: { vendor: "openai", authorization },
    })
    expect(code(reply)).toBe("verification_failed")
    expect(await stored("openai")).toBe(KEY)
  })
})

describe("GET /inference/capabilities on the phone listener", () => {
  const read = (cookie?: string) =>
    call("/inference/capabilities", { method: "GET", cookie })

  it("is refused without a session", async () => {
    const reply = await read()
    expect([reply.status, code(reply)]).toEqual([401, "unauthenticated"])
  })

  it("lists the eligible kinds, the vendors and the limits, with no key set", async () => {
    const reply = await read(await signIn())
    expect(reply.status).toBe(200)
    expect(validateGateInferenceCapabilities(reply.body)).toEqual({
      ok: true,
      value: {
        remoteEligibleKinds: ["ask.plan"],
        vendors: ["anthropic", "openai", "gemini", "lumo"],
        protonMailVendors: ["lumo"],
        keys: [
          { vendor: "anthropic", set: false },
          { vendor: "openai", set: false },
          { vendor: "gemini", set: false },
          { vendor: "lumo", set: false },
        ],
        maxBuckets: 16,
        maxEscalationSteps: 2,
      },
    })
  })

  it("says which vendors have a key and never returns or logs one", async () => {
    await vault.set(vendorKeyEntry("openai"), KEY)
    await vault.set(vendorKeyEntry("gemini"), OTHER_KEY)
    const cookie = await signIn()
    const reply = await read(cookie)
    const checked = validateGateInferenceCapabilities(reply.body)
    expect(checked.ok && checked.value.keys).toEqual([
      { vendor: "anthropic", set: false },
      { vendor: "openai", set: true },
      { vendor: "gemini", set: true },
      { vendor: "lumo", set: false },
    ])
    expect(leaks(reply, KEY)).toBe(false)
    expect(leaks(reply, OTHER_KEY)).toBe(false)
  })

  it("reports every key as not set when the gate has no vault", async () => {
    state = { ...state, vault: undefined }
    const reply = await read(await signIn())
    const checked = validateGateInferenceCapabilities(reply.body)
    expect(checked.ok && checked.value.keys.map((k) => k.set)).toEqual([
      false,
      false,
      false,
      false,
    ])
  })

  it("answers 503 rather than 'no key' when the keychain is locked", async () => {
    const cookie = await signIn()
    state = {
      ...state,
      vault: {
        get: () => Promise.reject(new KeychainLockedError()),
        set: () => Promise.resolve(),
        delete: () => Promise.resolve(),
      },
    }
    const reply = await read(cookie)
    expect([reply.status, code(reply)]).toEqual([503, "unavailable"])
  })
})
