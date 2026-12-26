import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest"
import {
  validateGateConnectorHealth,
  validateGateControlPrepared,
  validateGateLoginOptions,
} from "@eido/schemas"
import type { GateControlPrepared, StackSettingsWrite } from "@eido/schemas"
import { BRIDGE_PASSWORD_KEY } from "./bridge/bridge"
import { createTestCertificate } from "./bridge/test-certificate"
import { reconcileBridgePin, removeConnectorSecrets } from "./connector-secrets"
import type { GateRequest, Handler, Reply } from "./http"
import { prepareControlApproval } from "./control-approvals"
import { PHONE_ROUTES, phoneHandler } from "./phone-routes"
import type { PhoneState } from "./phone-routes"
import { SupervisorUnavailableError } from "./supervisor-client"
import type { SupervisorClient } from "./supervisor-client"
import {
  assertion,
  auditRows,
  controlAuthorization,
  loggedText,
  MAIL_OPS,
  manifest,
  setup,
  testAuthenticator,
  WEBAUTHN,
} from "./test-fixtures"
import type { Setup, TestAuthenticator } from "./test-fixtures"
import { InMemoryVault } from "./vault/vault"
import { guardedGate } from "./access/guarded.test-support"
import type { VaultKey } from "./vault/vault"

const HOST = "gate.example.invalid"
const START = new Date("2026-11-06T08:00:00.000Z")

// Synthetic credentials only. Built from parts, so no line holds a credential-shaped URL.
const PASSWORD = "test-bridge-pass-61c4"
const SIMPLEFIN_HOST = "beta-bridge.simplefin.org"
const CLAIM_URL = `https://${SIMPLEFIN_HOST}/simplefin/claim/test-claim-661`
const SETUP_TOKEN = Buffer.from(CLAIM_URL).toString("base64")
const ACCESS_USERINFO = ["test-user-661", "test-simplefin-pass-661"].join(":")
const ACCESS_URL = `https://${ACCESS_USERINFO}@${SIMPLEFIN_HOST}/simplefin`
const SIMPLEFIN_KEY: VaultKey = {
  connector: "simplefin",
  kind: "api_key",
  client: "read",
}

let s: Setup
let state: PhoneState
let vault: InMemoryVault
let auth: TestAuthenticator
let handler: Handler
let current: ReturnType<typeof createTestCertificate>
let next: ReturnType<typeof createTestCertificate>
let writes: StackSettingsWrite[]
let claims: string[]
let claimAnswer: () => Response

beforeAll(() => {
  current = createTestCertificate()
  next = createTestCertificate()
})
afterAll(() => {
  current.cleanup()
  next.cleanup()
})

function supervisor(): SupervisorClient {
  const refuse = () => Promise.reject(new Error("not used here"))
  return {
    jobs: refuse,
    start: refuse,
    stop: refuse,
    restart: refuse,
    models: refuse,
    useModel: refuse,
    fetchModel: refuse,
    loginItem: refuse,
    setLoginItem: refuse,
    update: refuse,
    lookForUpdate: refuse,
    offerUpdateAgain: refuse,
    updateSeen: refuse,
    startUpdate: refuse,
    setup: refuse,
    recordSetup: refuse,
    changeSettings: refuse,
    repair: refuse,
    settings: () => Promise.resolve({ sha256: "a".repeat(64), settings: {} }),
    writeSettings: (write) => {
      writes.push(write)
      return Promise.resolve({ sha256: "b".repeat(64), settings: {} })
    },
  }
}

beforeEach(() => {
  s = setup([
    manifest("proton-mail", MAIL_OPS),
    manifest("simplefin", MAIL_OPS),
  ])
  vault = new InMemoryVault()
  auth = testAuthenticator()
  writes = []
  claims = []
  claimAnswer = () => new Response(ACCESS_URL, { status: 200 })
  state = {
    db: s.db,
    policy: s.policy,
    webAuthn: WEBAUTHN,
    vault,
    // The pin points at `current`'s fingerprint but at `next`'s file, as after the owner
    // re-exports a regenerated Bridge certificate to the configured path.
    bridge: {
      certificateSha256: current.sha256,
      certificatePath: next.certPath,
    },
    supervisor: supervisor(),
    probes: { "proton-mail": () => Promise.resolve("ok") },
    fetch: (input) => {
      claims.push(input instanceof Request ? input.url : input.toString())
      return Promise.resolve(claimAnswer())
    },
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
  options: { cookie?: string; body?: unknown } = {}
): Promise<Reply> {
  const request: GateRequest = {
    method: "POST",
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

async function stepUp(cookie: string): Promise<void> {
  const options = validateGateLoginOptions(
    (await call("/auth/step-up/options", { cookie })).body
  )
  if (!options.ok) throw new Error("step-up options do not match the schema")
  const reply = await call("/auth/step-up", {
    cookie,
    body: {
      assertion: assertion(auth, options.value.challenge, { signCount: 1 }),
    },
  })
  expect(reply.status).toBe(200)
}

async function prepare(
  path: string,
  cookie: string,
  body: unknown = {}
): Promise<GateControlPrepared> {
  const reply = await call(path, { cookie, body })
  expect(reply.status).toBe(200)
  const parsed = validateGateControlPrepared(reply.body)
  if (!parsed.ok) throw new Error("the ceremony does not match the schema")
  return parsed.value
}

const tierOf = (path: string) =>
  PHONE_ROUTES.find((route) => route.path === path)?.tier

describe("connector secret routes (#661)", () => {
  it("are signed, prepared with a session, and removed with one", async () => {
    expect(
      [
        "/admin/secrets/bridge",
        "/admin/secrets/bridge-pin",
        "/admin/secrets/simplefin",
        "/admin/secrets/bridge/prepare",
        "/admin/secrets/bridge-pin/prepare",
        "/admin/secrets/simplefin/prepare",
        "/admin/connectors/:id/remove",
      ].map(tierOf)
    ).toEqual([
      "signed",
      "signed",
      "signed",
      "session",
      "session",
      "session",
      "session",
    ])
    const anonymous = await call("/admin/secrets/bridge", { body: {} })
    expect([anonymous.status, code(anonymous)]).toEqual([
      401,
      "unauthenticated",
    ])
  })

  it("seals the Bridge password once the passkey signs, checks the connector, and never echoes it", async () => {
    const cookie = await signIn()
    const ceremony = await prepare("/admin/secrets/bridge/prepare", cookie, {
      certificateSha256: current.sha256,
    })
    expect(JSON.parse(ceremony.payload)).toEqual({
      action: "connector.secret.set",
      connector: "proton-mail",
      certificateSha256: current.sha256,
    })
    const reply = await call("/admin/secrets/bridge", {
      cookie,
      body: {
        approval: controlAuthorization(s.db, ceremony).request,
        certificateSha256: current.sha256,
        password: PASSWORD,
      },
    })
    expect(reply.status).toBe(201)
    expect(await vault.get(BRIDGE_PASSWORD_KEY)).toBe(PASSWORD)
    const health = validateGateConnectorHealth(reply.body)
    if (!health.ok) throw new Error("the reply does not match the schema")
    expect(health.value.connectors.map(({ name }) => name)).toEqual([
      "proton-mail",
    ])
    expect(JSON.stringify(reply.body)).not.toContain(PASSWORD)
    expect(loggedText(s.db)).not.toContain(PASSWORD)
    expect(auditRows(s.db).map(({ action }) => action)).toEqual(
      expect.arrayContaining(["connector.secret.set", "connector.connected"])
    )
  })

  it("pins a never-pinned Bridge connector from its reviewed manifest, unsigned, when the password is sealed (#1218)", async () => {
    const calendar = manifest("proton-calendar", MAIL_OPS)
    state = {
      ...state,
      probes: {
        "proton-mail": () => Promise.resolve("ok"),
        "proton-calendar": () => Promise.resolve("ok"),
      },
      reviewedManifest: (name) =>
        name === "proton-calendar" ? calendar : undefined,
    }
    const cookie = await signIn()
    const ceremony = await prepare("/admin/secrets/bridge/prepare", cookie, {
      certificateSha256: current.sha256,
    })
    const reply = await call("/admin/secrets/bridge", {
      cookie,
      body: {
        approval: controlAuthorization(s.db, ceremony).request,
        certificateSha256: current.sha256,
        password: PASSWORD,
      },
    })
    const health = validateGateConnectorHealth(reply.body)
    if (!health.ok) throw new Error("the reply does not match the schema")
    expect(
      health.value.connectors.map(({ name, health }) => [name, health])
    ).toEqual([
      ["proton-calendar", "healthy"],
      ["proton-mail", "healthy"],
    ])
    expect(
      auditRows(s.db)
        .filter((r) => r.action === "connector.pinned")
        .map((r) => [r.actor, r.target])
        .at(-1)
    ).toEqual(["gate", "proton-calendar"])
  })

  it("seals nothing for a forged, unsigned or other-pin request", async () => {
    const cookie = await signIn()
    const ceremony = await prepare("/admin/secrets/bridge/prepare", cookie, {
      certificateSha256: current.sha256,
    })
    const signed = controlAuthorization(s.db, ceremony).request
    if (typeof signed !== "object" || signed === null)
      throw new Error("no approval")
    const forged = await call("/admin/secrets/bridge", {
      cookie,
      body: {
        approval: { ...signed, nonce: "A".repeat(43) },
        certificateSha256: current.sha256,
        password: PASSWORD,
      },
    })
    expect([forged.status, code(forged)]).toEqual([403, "verification_failed"])
    const unsigned = await call("/admin/secrets/bridge", {
      cookie,
      body: { certificateSha256: current.sha256, password: PASSWORD },
    })
    expect(unsigned.status).toBe(400)
    // The signature binds the pin: the same assertion for another pin is refused.
    const otherPin = await call("/admin/secrets/bridge", {
      cookie,
      body: {
        approval: signed,
        certificateSha256: next.sha256,
        password: PASSWORD,
      },
    })
    expect([otherPin.status, code(otherPin)]).toEqual([409, "pin_mismatch"])
    const prepareOther = await call("/admin/secrets/bridge/prepare", {
      cookie,
      body: { certificateSha256: next.sha256 },
    })
    expect(code(prepareOther)).toBe("pin_mismatch")
    expect(await vault.get(BRIDGE_PASSWORD_KEY)).toBeUndefined()
    expect(loggedText(s.db)).not.toContain(PASSWORD)
  })

  it("changes the pin: deletes the stored password and writes the new pin to the stack settings", async () => {
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    const cookie = await signIn()
    const ceremony = await prepare(
      "/admin/secrets/bridge-pin/prepare",
      cookie,
      {
        certificateSha256: next.sha256,
      }
    )
    const reply = await call("/admin/secrets/bridge-pin", {
      cookie,
      body: {
        approval: controlAuthorization(s.db, ceremony).request,
        certificateSha256: next.sha256,
      },
    })
    expect([reply.status, reply.body]).toEqual([
      200,
      { certificateSha256: next.sha256 },
    ])
    expect(await vault.get(BRIDGE_PASSWORD_KEY)).toBeUndefined()
    expect(writes).toEqual([
      {
        expectedSha256: "a".repeat(64),
        set: { EIDO_BRIDGE_CERT_SHA256: next.sha256 },
      },
    ])
    // The gate restarting with the new pin keeps the (now empty) slot; no second delete is due.
    expect(await reconcileBridgePin(s.db, vault, next.sha256)).toBe("kept")
  })

  it("refuses a pin the certificate file does not match, before anything is signed", async () => {
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    const cookie = await signIn()
    const reply = await call("/admin/secrets/bridge-pin/prepare", {
      cookie,
      body: { certificateSha256: "0".repeat(64) },
    })
    expect([reply.status, code(reply)]).toEqual([409, "certificate_mismatch"])
    const same = await call("/admin/secrets/bridge-pin/prepare", {
      cookie,
      body: { certificateSha256: current.sha256 },
    })
    expect([same.status, code(same)]).toEqual([400, "invalid_request"])
    expect(await vault.get(BRIDGE_PASSWORD_KEY)).toBe(PASSWORD)
    expect(writes).toEqual([])
  })

  it("claims the SimpleFIN access URL only after the signature, and seals it", async () => {
    const cookie = await signIn()
    const ceremony = await prepare("/admin/secrets/simplefin/prepare", cookie)
    const unsigned = await call("/admin/secrets/simplefin", {
      cookie,
      body: {
        approval: { id: ceremony.id, nonce: ceremony.nonce, assertion: {} },
        setupToken: SETUP_TOKEN,
      },
    })
    expect(unsigned.status).toBe(400)
    expect(claims).toEqual([])
    const reply = await call("/admin/secrets/simplefin", {
      cookie,
      body: {
        approval: controlAuthorization(s.db, ceremony).request,
        setupToken: SETUP_TOKEN,
      },
    })
    expect(reply.status).toBe(201)
    expect(claims).toEqual([CLAIM_URL])
    expect(await vault.get(SIMPLEFIN_KEY)).toBe(ACCESS_URL)
    for (const secret of [SETUP_TOKEN, ACCESS_URL, ACCESS_USERINFO]) {
      expect(JSON.stringify(reply.body)).not.toContain(secret)
      expect(loggedText(s.db)).not.toContain(secret)
    }
  })

  it.each([
    [403, /already claimed, possibly by someone else/],
    [404, /did not hand over the access URL/],
  ])(
    "reports a claim Bridge answers %i with and stores nothing",
    async (status, message) => {
      claimAnswer = () => new Response("", { status })
      const cookie = await signIn()
      const ceremony = await prepare("/admin/secrets/simplefin/prepare", cookie)
      const reply = await call("/admin/secrets/simplefin", {
        cookie,
        body: {
          approval: controlAuthorization(s.db, ceremony).request,
          setupToken: SETUP_TOKEN,
        },
      })
      expect([reply.status, code(reply)]).toEqual([502, "claim_failed"])
      expect(JSON.stringify(reply.body)).toMatch(message)
      expect(await vault.get(SIMPLEFIN_KEY)).toBeUndefined()
    }
  )

  it("remove deletes only the connector's vault entries", async () => {
    await vault.set(SIMPLEFIN_KEY, ACCESS_URL)
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    const before = s.db
      .prepare("SELECT name, enabled FROM connectors ORDER BY name")
      .all()
    const cookie = await signIn()
    await stepUp(cookie)
    const reply = await call("/admin/connectors/simplefin/remove", { cookie })
    expect([reply.status, reply.body]).toEqual([
      200,
      { connector: "simplefin" },
    ])
    expect(await vault.get(SIMPLEFIN_KEY)).toBeUndefined()
    expect(await vault.get(BRIDGE_PASSWORD_KEY)).toBe(PASSWORD)
    expect(
      s.db.prepare("SELECT name, enabled FROM connectors ORDER BY name").all()
    ).toEqual(before)
    expect(auditRows(s.db).map(({ action }) => action)).toContain(
      "connector.secrets.removed"
    )
  })
})

describe("under the protected record, as the gate runs", () => {
  it.each([false, true])(
    "removes a connector (a change prepared for it: %s)",
    async (waiting) => {
      const gate = guardedGate()
      try {
        await vault.set(SIMPLEFIN_KEY, ACCESS_URL)
        if (waiting)
          prepareControlApproval(
            gate.db,
            "policy.set",
            "connector_secret:simplefin",
            {}
          )
        expect(
          await removeConnectorSecrets({ db: gate.db, vault }, "simplefin")
        ).toMatchObject({ status: 200 })
        expect(await vault.get(SIMPLEFIN_KEY)).toBeUndefined()
        expect(gate.denied()).toBeUndefined()
      } finally {
        gate.cleanup()
      }
    }
  )
})

describe("removing a connector ends what was prepared before it", () => {
  it("invariant: a setup token that was signed for before the removal is not claimed", async () => {
    const cookie = await signIn()
    const ceremony = await prepare("/admin/secrets/simplefin/prepare", cookie)
    const approval = controlAuthorization(s.db, ceremony).request
    await call("/admin/connectors/simplefin/remove", { cookie })
    const reply = await call("/admin/secrets/simplefin", {
      cookie,
      body: { approval, setupToken: SETUP_TOKEN },
    })
    expect([reply.status, code(reply)]).toEqual([409, "stale"])
    expect(claims).toEqual([])
    expect(await vault.get(SIMPLEFIN_KEY)).toBeUndefined()
  })

  it("invariant: a SimpleFIN claim that is under way stores nothing once the connector is removed", async () => {
    const cookie = await signIn()
    const ceremony = await prepare("/admin/secrets/simplefin/prepare", cookie)
    state.fetch = async (input) => {
      claims.push(input instanceof Request ? input.url : input.toString())
      await call("/admin/connectors/simplefin/remove", { cookie })
      return claimAnswer()
    }
    const reply = await call("/admin/secrets/simplefin", {
      cookie,
      body: {
        approval: controlAuthorization(s.db, ceremony).request,
        setupToken: SETUP_TOKEN,
      },
    })
    expect([reply.status, code(reply)]).toEqual([409, "stale"])
    expect(claims).toEqual([CLAIM_URL])
    expect(await vault.get(SIMPLEFIN_KEY)).toBeUndefined()
  })

  it("invariant: a Bridge password the vault is writing goes with the connector", async () => {
    const cookie = await signIn()
    const pin = { certificateSha256: current.sha256 }
    const ceremony = await prepare("/admin/secrets/bridge/prepare", cookie, pin)
    const slow = new InMemoryVault()
    const set = slow.set.bind(slow)
    slow.set = async (key, secret) => {
      await call("/admin/connectors/proton-mail/remove", { cookie })
      await set(key, secret)
    }
    state.vault = slow
    const reply = await call("/admin/secrets/bridge", {
      cookie,
      body: {
        ...pin,
        approval: controlAuthorization(s.db, ceremony).request,
        password: PASSWORD,
      },
    })
    expect([reply.status, code(reply)]).toEqual([409, "stale"])
    expect(await slow.get(BRIDGE_PASSWORD_KEY)).toBeUndefined()
  })

  it.each([
    [
      "proton-mail",
      ["connector_secret:proton-mail", "connector_pin:proton-mail"],
    ],
    ["gmail", ["connector_oauth:gmail", "connector_oauth:gmail-read"]],
    ["things", ["connector_enable:things"]],
  ])(
    "invariant: every way to connect %s has to be asked for again",
    async (connector, targets) => {
      const other = "connector_oauth:drive"
      for (const target of [...targets, other])
        prepareControlApproval(s.db, "policy.set", target, {})
      const cookie = await signIn()
      await call(`/admin/connectors/${connector}/remove`, { cookie })
      expect(
        s.db
          .prepare(
            "SELECT target FROM control_approvals WHERE used_at IS NULL AND superseded_at IS NULL"
          )
          .all()
      ).toEqual([{ target: other }])
    }
  )
})

describe("connector secret refusals (#661)", () => {
  it("answers 503 without Bridge, a vault or the supervisor, and stores nothing", async () => {
    const cookie = await signIn()
    const { bridge: _bridge, ...noBridge } = state
    state = noBridge
    for (const path of [
      "/admin/secrets/bridge/prepare",
      "/admin/secrets/bridge-pin/prepare",
    ]) {
      const reply = await call(path, {
        cookie,
        body: { certificateSha256: next.sha256 },
      })
      expect([path, reply.status, code(reply)]).toEqual([
        path,
        503,
        "unavailable",
      ])
    }
    state = { ...state, bridge: _bridge, supervisor: undefined }
    const pin = await call("/admin/secrets/bridge-pin/prepare", {
      cookie,
      body: { certificateSha256: next.sha256 },
    })
    expect([pin.status, code(pin)]).toEqual([503, "supervisor_unavailable"])
    const ceremony = await prepare("/admin/secrets/simplefin/prepare", cookie)
    state = { ...state, supervisor: supervisor(), vault: undefined }
    const simplefin = await call("/admin/secrets/simplefin", {
      cookie,
      body: {
        approval: controlAuthorization(s.db, ceremony).request,
        setupToken: SETUP_TOKEN,
      },
    })
    expect([simplefin.status, code(simplefin)]).toEqual([503, "unavailable"])
    expect(claims).toEqual([])
    await stepUp(cookie)
    const remove = await call("/admin/connectors/simplefin/remove", { cookie })
    expect([remove.status, code(remove)]).toEqual([503, "unavailable"])
  })

  it("refuses a forged pin change and keeps the password", async () => {
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    const cookie = await signIn()
    const ceremony = await prepare(
      "/admin/secrets/bridge-pin/prepare",
      cookie,
      {
        certificateSha256: next.sha256,
      }
    )
    const signed = controlAuthorization(s.db, ceremony).request
    if (typeof signed !== "object" || signed === null)
      throw new Error("no approval")
    const reply = await call("/admin/secrets/bridge-pin", {
      cookie,
      body: {
        approval: { ...signed, nonce: "A".repeat(43) },
        certificateSha256: next.sha256,
      },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(await vault.get(BRIDGE_PASSWORD_KEY)).toBe(PASSWORD)
    expect(writes).toEqual([])
  })

  it("reports a supervisor that cannot write the new pin, after the password is gone", async () => {
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    state = {
      ...state,
      supervisor: {
        ...supervisor(),
        settings: () => Promise.reject(new SupervisorUnavailableError("down")),
      },
    }
    const cookie = await signIn()
    const ceremony = await prepare(
      "/admin/secrets/bridge-pin/prepare",
      cookie,
      {
        certificateSha256: next.sha256,
      }
    )
    const reply = await call("/admin/secrets/bridge-pin", {
      cookie,
      body: {
        approval: controlAuthorization(s.db, ceremony).request,
        certificateSha256: next.sha256,
      },
    })
    expect([reply.status, code(reply)]).toEqual([503, "supervisor_unavailable"])
    expect(await vault.get(BRIDGE_PASSWORD_KEY)).toBeUndefined()
  })

  it("refuses a setup token that is not a SimpleFIN claim URL, without calling out", async () => {
    const cookie = await signIn()
    const ceremony = await prepare("/admin/secrets/simplefin/prepare", cookie)
    const reply = await call("/admin/secrets/simplefin", {
      cookie,
      body: {
        approval: controlAuthorization(s.db, ceremony).request,
        setupToken: "not-base64-at-all",
      },
    })
    expect([reply.status, code(reply)]).toEqual([400, "invalid_setup_token"])
    expect(claims).toEqual([])
  })

  it("refuses a forged SimpleFIN approval without claiming", async () => {
    const cookie = await signIn()
    const ceremony = await prepare("/admin/secrets/simplefin/prepare", cookie)
    const signed = controlAuthorization(s.db, ceremony).request
    if (typeof signed !== "object" || signed === null)
      throw new Error("no approval")
    const reply = await call("/admin/secrets/simplefin", {
      cookie,
      body: {
        approval: { ...signed, nonce: "A".repeat(43) },
        setupToken: SETUP_TOKEN,
      },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(claims).toEqual([])
  })

  it("remove refuses a malformed name, and clears the Bridge pin record for proton-mail", async () => {
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    await reconcileBridgePin(s.db, vault, current.sha256)
    const cookie = await signIn()
    await stepUp(cookie)
    const bad = await call("/admin/connectors/Bad_Name/remove", { cookie })
    expect([bad.status, code(bad)]).toEqual([400, "invalid_request"])
    const reply = await call("/admin/connectors/proton-mail/remove", { cookie })
    expect(reply.status).toBe(200)
    expect(await vault.get(BRIDGE_PASSWORD_KEY)).toBeUndefined()
    expect(s.db.prepare("SELECT * FROM bridge_password_pin").all()).toEqual([])
  })
})

describe("reconcileBridgePin (#661)", () => {
  it("records the first pin, keeps the password for it, and deletes it when the pin changes", async () => {
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    expect(await reconcileBridgePin(s.db, vault, current.sha256)).toBe("kept")
    expect(await reconcileBridgePin(s.db, vault, current.sha256)).toBe("kept")
    expect(await vault.get(BRIDGE_PASSWORD_KEY)).toBe(PASSWORD)
    expect(await reconcileBridgePin(s.db, vault, next.sha256)).toBe("deleted")
    expect(await vault.get(BRIDGE_PASSWORD_KEY)).toBeUndefined()
    expect(auditRows(s.db).map(({ action }) => action)).toContain(
      "connector.secret.deleted"
    )
  })
})
