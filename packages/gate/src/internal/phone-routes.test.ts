import { createECDH, createHash, randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  ACCESS_AREAS,
  ACCESS_DIAL,
  KIND_ACCESS,
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
  validateGateAuditChainStatus,
  validateGateAuditPage,
  validateGateBackupStatus,
  validateGateConnectorSettings,
  validateGateControlStatus,
  validateGateCredentialStatus,
  validateGateApiError,
  validateGateBatchDecisionResult,
  validateGateDecisionResult,
  validateGateEnrolOptions,
  validateGateEnrolled,
  validateGateRecoveryCancelPrepared,
  validateGateRecoveryCompleted,
  validateGateRecoveryKey,
  validateGateRecoveryWindow,
  validateGateEnrolmentCode,
  validateGateEnrolmentCodePrepared,
  validateGateGoogleConnectPrepared,
  validateGateGoogleConnectStarted,
  validateGateIntentHistory,
  validateGateLoginOptions,
  validateGatePendingIntentList,
  validateGatePrepareApproval,
  validateGateSession,
  validateGatePasskeyList,
  validateGateRepinPrepared,
  validateGateRepinResult,
  validateGateNotRunList,
  validateGateResolveResult,
  validateGateRetryResult,
  validateGateUndoResult,
} from "@eido/schemas"
import type {
  GateAuditAction,
  GateIntentInjection,
  Intent,
  StackSetup,
  ConnectorManifest,
} from "@eido/schemas"
import type { Body, GateRequest, Handler, Reply } from "./http"
import { append } from "./audit"
import { APPLE_CONNECTOR } from "./apple/apple-routes"
import {
  beginConnectorRead,
  recordConnectorAccountEmail,
  markConnectorSessionUnavailable,
  recordConnectorReadFailure,
  recordConnectorReadSuccess,
} from "./connector-health"
import {
  checkDrift,
  disableOutdatedPin,
  getConnectorState,
  manifestHash,
} from "./connectors"
import { canonicalize, payloadHash } from "./canonical"
import { prepareControlApproval } from "./control-approvals"
import {
  MemoryControlStore,
  attachControlCheckpoint,
} from "./control-checkpoint"
import { GoogleFlows } from "./google-connect"
import { InMemoryVault } from "./vault/vault"
import { ownerApproved } from "./decisions/run"
import { editIntent, pendingIntents, propose, transition } from "./intents"
import type { ProposeInput } from "./intents"
import { recordProbe } from "./push-reliability"
import { revokeCredential } from "./credentials"
import { checkEnrolmentCode, issueEnrolmentCode } from "./enrolment"
import {
  matchRoute,
  phoneHandler,
  routePath,
  tierRefusal,
} from "./phone-routes"
import {
  getWebSessionPublicKey,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  startSession,
  verifyWebSession,
  WEB_SESSION_COOKIE,
} from "./sessions"
import { apnsTokens, registerApnsToken } from "./apns-tokens"
import { readReviewedManifest } from "./repin"
import { DATA_DIR_ENV, placeReviewedManifest } from "../reviewed-manifest"
import { createExecutor } from "./executor"
import type { ExecutionResult } from "./executor"
import {
  preparePushRegistration,
  registerPushSubscription,
} from "./push-subscriptions"
import type { PhoneState } from "./phone-routes"
import { executeUnasked } from "./phone/approvals"
import {
  assertion,
  signedFileRoots,
  auditRows,
  FLAG_UP,
  controlAuthorization,
  loggedText,
  registration,
  deviceRegistration,
  testDeviceKey,
  FILE_OPS,
  MAIL_OPS,
  THINGS_OPS,
  manifest,
  deviceChallenge,
  sample,
  setup,
  shownNow,
  signedPin,
  signedAccess,
  testAuthenticator,
  WEBAUTHN,
} from "./test-fixtures"
import type { Setup, TestAuthenticator } from "./test-fixtures"

const HOST = "gate.example.invalid"
const START = new Date("2026-10-19T08:00:00.000Z")
const HOUR = 60 * 60 * 1000

let s: Setup
let state: PhoneState
let at: Date
let auth: TestAuthenticator
let shared: Handler | undefined

type Options = {
  host?: string | null
  cookie?: string
  body?: unknown
  raw?: Body
  contentType?: string | null
  basePath?: string
  query?: URLSearchParams
  undo?: (id: string) => Promise<ExecutionResult>
  execute?: (id: string) => Promise<ExecutionResult>
  /** Runs after the request is let in and before its body is here. */
  whileSending?: () => void
}

async function call(
  method: string,
  path: string,
  options: Options = {}
): Promise<Reply> {
  // One handler per test, as one gate process: the step-up elevations live in it.
  const handler =
    options.basePath === undefined &&
    options.undo === undefined &&
    options.execute === undefined
      ? (shared ??= phoneHandler({
          gate: () => state,
          allowedHosts: [HOST],
          basePath: "",
          now: () => at,
        }))
      : phoneHandler({
          gate: () => state,
          allowedHosts: [HOST],
          basePath: options.basePath ?? "",
          now: () => at,
          undo: options.undo,
          execute: options.execute,
        })
  const host = options.host === undefined ? HOST : options.host
  const contentType =
    options.contentType === undefined ? "application/json" : options.contentType
  const body: Body =
    options.raw ??
    (options.body === undefined
      ? { ok: true, text: "" }
      : { ok: true, text: JSON.stringify(options.body) })
  const request: GateRequest = {
    method,
    path: path.split("?")[0] ?? path,
    query: options.query ?? new URLSearchParams(path.split("?")[1] ?? ""),
    headers: {
      ...(host === null ? {} : { host }),
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      ...(method === "POST" && contentType !== null ? { contentType } : {}),
    },
    body: () => {
      options.whileSending?.()
      return Promise.resolve(body)
    },
  }
  return handler(request)
}

function enrol(who: TestAuthenticator): void {
  s.db
    .prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
    )
    .run(who.credentialId, who.publicKey, START.toISOString())
}

function code(reply: Reply): unknown {
  return typeof reply.body === "object" &&
    reply.body !== null &&
    "code" in reply.body
    ? reply.body.code
    : undefined
}

async function signIn(): Promise<string> {
  const options = await call("POST", "/auth/login/options")
  const parsed = validateGateLoginOptions(options.body)
  if (!parsed.ok) throw new Error("login options do not match the schema")
  const reply = await call("POST", "/auth/login", {
    body: { assertion: assertion(auth, parsed.value.challenge) },
  })
  const rawCookie = reply.headers?.["set-cookie"]
  const cookie = typeof rawCookie === "string" ? rawCookie : rawCookie?.[0]
  if (typeof cookie !== "string")
    throw new Error(`login refused: ${String(code(reply))}`)
  return cookie.split(";")[0] ?? ""
}

function pendingSend(
  extra: {
    rationale?: string
    subject?: string
    injection?: GateIntentInjection
  } = {}
): string {
  const result = propose(s.db, s.policy, {
    intent: sample(
      "email.send",
      extra.subject === undefined ? {} : { subject: extra.subject }
    ),
    origin: "reactive",
    contextPackId: "pack-1",
    documentIds: ["doc-1", "doc-2"],
    ...(extra.rationale === undefined ? {} : { rationale: extra.rationale }),
    ...(extra.injection === undefined ? {} : { injection: extra.injection }),
  })
  if (!result.ok || result.state !== "pending") throw new Error("not pending")
  return result.intentId
}

function pendingConfirmField(args?: Record<string, unknown>): string {
  const result = propose(s.db, s.policy, {
    intent: sample("confirm.field", args),
    origin: "reactive",
  })
  if (!result.ok || result.state !== "pending") throw new Error("not pending")
  return result.intentId
}

function intentState(id: string): unknown {
  return s.db.prepare("SELECT state FROM intents WHERE id = ?").get(id)?.[
    "state"
  ]
}

beforeEach(() => {
  s = setup()
  state = { db: s.db, policy: s.policy, webAuthn: WEBAUTHN }
  at = START
  auth = testAuthenticator()
  shared = undefined
})

describe("phoneHandler: public route attempt limit", () => {
  const options = () =>
    call("POST", "/auth/login/options", { body: {} }).then((r) => r.status)

  it("answers 429 busy after 30 attempts in a minute, and recovers in the next window", async () => {
    for (let i = 0; i < 30; i++) expect(await options()).toBe(200)
    const refused = await call("POST", "/auth/login/options", { body: {} })
    expect([refused.status, code(refused)]).toEqual([429, "busy"])
    at = new Date(at.getTime() + 60_000)
    expect(await options()).toBe(200)
  })

  it("counts each public route on its own and leaves session routes alone", async () => {
    enrol(auth)
    const cookie = await signIn()
    for (let i = 0; i < 31; i++) await options()
    expect(
      (await call("POST", "/passkey/enroll/options", { body: { code: "x" } }))
        .status
    ).not.toBe(429)
    for (let i = 0; i < 31; i++) {
      expect((await call("GET", "/approvals", { cookie })).status).toBe(200)
    }
  })
})

describe("phoneHandler: push subscriptions", () => {
  it("returns unavailable when the gate has no configured push vault", async () => {
    enrol(auth)
    const cookie = await signIn()
    expect((await call("GET", "/push/key", { cookie })).status).toBe(503)
    expect(
      (await call("POST", "/push/prepare", { cookie, body: {} })).status
    ).toBe(503)
    expect(
      (await call("POST", "/push/subscriptions", { cookie, body: {} })).status
    ).toBe(503)
  })

  it("refuses a signed registration whose endpoint changed after preparation", async () => {
    enrol(auth)
    const cookie = await signIn()
    state.push = {
      publicKey: () => Promise.resolve("synthetic-public-key"),
      notifyPending: () => undefined,
      notifyRecovery: () => Promise.resolve(),
      notifyExecution: () => Promise.resolve(),
      probe: () => Promise.resolve([]),
    }
    const receiver = createECDH("prime256v1")
    receiver.generateKeys()
    const subscription = {
      endpoint: "https://web.push.apple.com/one",
      p256dh: receiver
        .getPublicKey(undefined, "uncompressed")
        .toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    }
    const authorization = controlAuthorization(
      s.db,
      preparePushRegistration(s.db, subscription)
    )
    const changed = {
      ...subscription,
      endpoint: "https://web.push.apple.com/two",
    }
    const reply = await call("POST", "/push/subscriptions", {
      cookie,
      body: { subscription: changed, approval: authorization.request },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect((await call("GET", "/push/subscriptions", { cookie })).body).toEqual(
      { subscriptions: [] }
    )
  })

  it("answers push_host_refused for a subscription on another push host and stores nothing", async () => {
    enrol(auth)
    const cookie = await signIn()
    state.push = {
      publicKey: () => Promise.resolve("synthetic-public-key"),
      notifyPending: () => undefined,
      notifyRecovery: () => Promise.resolve(),
      notifyExecution: () => Promise.resolve(),
      probe: () => Promise.resolve([]),
    }
    const receiver = createECDH("prime256v1")
    receiver.generateKeys()
    const allowed = {
      endpoint: "https://web.push.apple.com/one",
      p256dh: receiver
        .getPublicKey(undefined, "uncompressed")
        .toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    }
    const elsewhere = {
      ...allowed,
      endpoint: "https://push.example.invalid/one",
    }
    const prepared = await call("POST", "/push/prepare", {
      cookie,
      body: elsewhere,
    })
    expect([prepared.status, code(prepared)]).toEqual([
      422,
      "push_host_refused",
    ])
    const authorization = controlAuthorization(
      s.db,
      preparePushRegistration(s.db, allowed)
    )
    const registered = await call("POST", "/push/subscriptions", {
      cookie,
      body: { subscription: elsewhere, approval: authorization.request },
    })
    expect([registered.status, code(registered)]).toEqual([
      422,
      "push_host_refused",
    ])
    expect((await call("GET", "/push/subscriptions", { cookie })).body).toEqual(
      { subscriptions: [] }
    )
  })

  it("no longer lists a subscription stored on a host the gate stopped sending to", async () => {
    enrol(auth)
    const cookie = await signIn()
    state.push = {
      publicKey: () => Promise.resolve("synthetic-public-key"),
      notifyPending: () => undefined,
      notifyRecovery: () => Promise.resolve(),
      notifyExecution: () => Promise.resolve(),
      probe: () => Promise.resolve([]),
    }
    const receiver = createECDH("prime256v1")
    receiver.generateKeys()
    const subscribe = async (endpoint: string) => {
      const subscription = {
        endpoint,
        p256dh: receiver
          .getPublicKey(undefined, "uncompressed")
          .toString("base64url"),
        auth: randomBytes(16).toString("base64url"),
      }
      const authorization = controlAuthorization(
        s.db,
        preparePushRegistration(s.db, subscription)
      )
      const registered = await call("POST", "/push/subscriptions", {
        cookie,
        body: { subscription, approval: authorization.request },
      })
      expect(registered.status).toBe(201)
      if (
        typeof registered.body !== "object" ||
        registered.body === null ||
        !("id" in registered.body) ||
        typeof registered.body.id !== "string"
      )
        throw new Error("registration did not return an id")
      return registered.body.id
    }
    const kept = await subscribe("https://web.push.apple.com/kept")
    await subscribe("https://web.push.apple.com/stale")
    s.db
      .prepare("UPDATE push_subscriptions SET created_at = ? WHERE id = ?")
      .run("2026-10-02T09:00:00.000Z", kept)
    // The stand-in for a row stored before the host check: same signed row, other host.
    s.db
      .prepare("UPDATE push_subscriptions SET endpoint = ? WHERE endpoint = ?")
      .run(
        "https://fcm.example.invalid/stale",
        "https://web.push.apple.com/stale"
      )
    expect((await call("GET", "/push/subscriptions", { cookie })).body).toEqual(
      { subscriptions: [{ id: kept, addedAt: "2026-10-02T09:00:00.000Z" }] }
    )
  })

  it("requires a session and a signed binding, then lists and removes the subscription", async () => {
    enrol(auth)
    const cookie = await signIn()
    state.push = {
      publicKey: () => Promise.resolve("synthetic-public-key"),
      notifyPending: () => undefined,
      notifyRecovery: () => Promise.resolve(),
      notifyExecution: () => Promise.resolve(),
      probe: () => Promise.resolve([]),
    }
    const receiver = createECDH("prime256v1")
    receiver.generateKeys()
    const subscription = {
      endpoint: "https://web.push.apple.com/one",
      p256dh: receiver
        .getPublicKey(undefined, "uncompressed")
        .toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    }
    expect((await call("GET", "/push/key")).status).toBe(401)
    expect((await call("GET", "/push/key", { cookie })).body).toEqual({
      publicKey: "synthetic-public-key",
    })
    const prepared = await call("POST", "/push/prepare", {
      cookie,
      body: subscription,
    })
    expect(prepared.status).toBe(200)
    if (
      typeof prepared.body !== "object" ||
      prepared.body === null ||
      !("challenge" in prepared.body) ||
      !("purpose" in prepared.body)
    )
      throw new Error("push preparation did not return a challenge")
    expect(prepared.body.purpose).toBe("policy.set")
    expect(typeof prepared.body.challenge).toBe("string")
    expect(
      (
        await call("POST", "/push/prepare", {
          cookie,
          body: { ...subscription, endpoint: "http://localhost/send" },
        })
      ).status
    ).toBe(400)
    const unsigned = await call("POST", "/push/subscriptions", {
      cookie,
      body: { subscription, approval: {} },
    })
    expect(unsigned.status).toBe(400)
    const ceremony = preparePushRegistration(s.db, subscription)
    const authorization = controlAuthorization(s.db, ceremony)
    const registered = await call("POST", "/push/subscriptions", {
      cookie,
      body: { subscription, approval: authorization.request },
    })
    expect(registered.status).toBe(201)
    if (
      typeof registered.body !== "object" ||
      registered.body === null ||
      !("id" in registered.body) ||
      typeof registered.body.id !== "string"
    )
      throw new Error("registration did not return an id")
    const id = registered.body.id
    s.db
      .prepare("UPDATE push_subscriptions SET created_at = ? WHERE id = ?")
      .run("2026-10-02T09:00:00.000Z", id)
    expect((await call("GET", "/push/subscriptions", { cookie })).body).toEqual(
      { subscriptions: [{ id, addedAt: "2026-10-02T09:00:00.000Z" }] }
    )
    expect((await call("POST", `/push/${id}/remove`, { cookie })).status).toBe(
      200
    )
    expect((await call("GET", "/push/subscriptions", { cookie })).body).toEqual(
      { subscriptions: [] }
    )
  })
})

describe("phoneHandler: push reliability measurement (#40)", () => {
  it("cannot probe when push is not configured, and reports an empty measurement as insufficient", async () => {
    enrol(auth)
    const cookie = await signIn()
    expect((await call("POST", "/push/probe", { cookie })).status).toBe(503)
    expect((await call("GET", "/push/reliability", { cookie })).body).toEqual({
      accepted: 0,
      onTime: 0,
      late: 0,
      missing: 0,
      awaitingUpload: 0,
      notAccepted: 0,
      verdict: "insufficient",
    })
  })

  it("requires a signed-in session on each route", async () => {
    expect((await call("POST", "/push/probe")).status).toBe(401)
    expect(
      (
        await call("POST", "/push/receipts", {
          body: { deviceNow: 1, receipts: [] },
        })
      ).status
    ).toBe(401)
    expect((await call("GET", "/push/reliability")).status).toBe(401)
  })

  it("probes, takes the device's receipts on the gate's clock and reports the result", async () => {
    enrol(auth)
    const cookie = await signIn()
    const sentAt = at.getTime()
    const receiver = createECDH("prime256v1")
    receiver.generateKeys()
    const subscription = {
      endpoint: "https://web.push.apple.com/one",
      p256dh: receiver
        .getPublicKey(undefined, "uncompressed")
        .toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    }
    const subscriptionId = registerPushSubscription(
      s.db,
      subscription,
      controlAuthorization(s.db, preparePushRegistration(s.db, subscription))
    )
    const ids = ["probe-a", "probe-b"]
    let sent = 0
    state.push = {
      publicKey: () => Promise.resolve("synthetic-public-key"),
      notifyPending: () => undefined,
      notifyRecovery: () => Promise.resolve(),
      notifyExecution: () => Promise.resolve(),
      probe: () => {
        const id = ids[sent++]
        if (id === undefined) return Promise.resolve([])
        // The route's caller sees the push service's status and the probe id, nothing else.
        recordProbe(s.db, {
          id,
          subscriptionId,
          sentAt,
          outcome: "sent",
          status: 201,
        })
        return Promise.resolve([
          { id, subscriptionId, outcome: "sent", status: 201 },
        ])
      },
    }
    const first = await call("POST", "/push/probe", { cookie })
    expect([first.status, first.body]).toEqual([
      200,
      {
        sends: [
          {
            probe: "probe-a",
            subscriptionId,
            outcome: "sent",
            status: 201,
          },
        ],
      },
    ])
    await call("POST", "/push/probe", { cookie })
    // The device's clock is 5 000 ms behind the gate's at upload: its 12 000 ms receipt is the
    // gate's 17 000 ms, which is 17 000 ms after the send and so on time.
    at = new Date(sentAt + 120_000)
    const uploaded = await call("POST", "/push/receipts", {
      cookie,
      body: {
        deviceNow: sentAt + 115_000,
        receipts: [
          { probe: "probe-a", receivedAt: sentAt + 12_000 },
          { probe: "unknown-probe", receivedAt: sentAt },
        ],
      },
    })
    expect([uploaded.status, uploaded.body]).toEqual([200, { stored: 2 }])
    expect((await call("GET", "/push/reliability", { cookie })).body).toEqual({
      accepted: 2,
      onTime: 1,
      late: 0,
      missing: 1,
      awaitingUpload: 0,
      notAccepted: 0,
      maxLatencyMs: 17_000,
      verdict: "fail",
    })
  })

  it.each([
    [{ receipts: [] }],
    [{ deviceNow: -1, receipts: [] }],
    [{ deviceNow: 1, receipts: [{ probe: "", receivedAt: 1 }] }],
    [{ deviceNow: 1, receipts: [{ probe: "p", receivedAt: 1.5 }] }],
    [{ deviceNow: 1, receipts: [], extra: true }],
  ])("refuses malformed receipts %j", async (body) => {
    enrol(auth)
    const cookie = await signIn()
    state.push = {
      publicKey: () => Promise.resolve("synthetic-public-key"),
      notifyPending: () => undefined,
      notifyRecovery: () => Promise.resolve(),
      notifyExecution: () => Promise.resolve(),
      probe: () => Promise.resolve([]),
    }
    expect(
      (await call("POST", "/push/receipts", { cookie, body })).status
    ).toBe(400)
  })
})

describe("phoneHandler: connector settings detail", () => {
  it("serves last success, manifest hash and asOf for healthy, open and drift-disabled connectors", async () => {
    enrol(auth)
    const cookie = await signIn()
    const READ = Date.parse("2026-10-19T08:30:00.000Z")
    recordConnectorReadSuccess(
      s.db,
      "mail",
      beginConnectorRead(s.db, "mail", READ),
      READ
    )
    for (let i = 0; i < 5; i += 1) {
      recordConnectorReadFailure(
        s.db,
        "calendar",
        "timeout",
        beginConnectorRead(s.db, "calendar", READ + i),
        READ + i
      )
    }
    checkDrift(s.db, "files", ["files.unpinned_tool"])
    markConnectorSessionUnavailable(s.db, "things")
    at = new Date("2026-10-19T09:00:00.000Z")

    const reply = await call("GET", "/connector-settings", { cookie })
    const checked = validateGateConnectorSettings(reply.body)
    if (!checked.ok) throw new Error("connector settings are invalid")
    expect(checked.value.asOf).toBe(at.toISOString())
    const byName = new Map(checked.value.connectors.map((c) => [c.name, c]))

    const mail = byName.get("mail")
    expect(mail).toMatchObject({
      enabled: true,
      health: "healthy",
      lastSuccessAt: new Date(READ).toISOString(),
    })
    expect(mail?.manifestHash).toMatch(/^[0-9a-f]{64}$/)
    expect(mail).not.toHaveProperty("drift")

    const calendar = byName.get("calendar")
    expect(calendar).toMatchObject({ enabled: true, health: "open" })
    expect(calendar).not.toHaveProperty("lastSuccessAt")
    expect(calendar).not.toHaveProperty("drift")

    expect(byName.get("things")).toMatchObject({
      health: "healthy",
      consecutiveFailures: 0,
      unavailable: "session_unavailable",
    })
    expect(byName.get("things")).not.toHaveProperty("lastError")

    const files = byName.get("files")
    expect(files?.enabled).toBe(false)
    expect(files?.drift?.added).toEqual(["files.unpinned_tool"])
    expect(files?.drift?.removed.length).toBeGreaterThan(0)
    expect(files?.manifestHash).toBe(manifestHash(manifest("files", FILE_OPS)))
    expect(JSON.stringify(reply.body)).not.toMatch(/token|secret/i)
  })

  it("says which connectors the vault holds a credential for, never the credential (#672, #1393)", async () => {
    for (const name of ["proton-mail", "gmail", "simplefin"])
      signedPin(s.db, manifest(name, MAIL_OPS))
    enrol(auth)
    const cookie = await signIn()
    const vault = new InMemoryVault()
    state.vault = vault
    const read = async () => {
      const reply = await call("GET", "/connector-settings", { cookie })
      const checked = validateGateConnectorSettings(reply.body)
      if (!checked.ok) throw new Error("connector settings invalid")
      return {
        text: JSON.stringify(reply.body),
        stored: Object.fromEntries(
          checked.value.connectors.map((c) => [c.name, c.credentialStored])
        ),
        gmail: checked.value.connectors.find((c) => c.name === "gmail"),
      }
    }

    // The pin row alone is written at gate start, with or without a password.
    s.db
      .prepare(
        "INSERT INTO bridge_password_pin (singleton, certificate_sha256) VALUES (1, ?)"
      )
      .run("a".repeat(64))
    const before = await read()
    expect(before.stored).toMatchObject({
      "proton-mail": false,
      gmail: false,
      simplefin: false,
    })
    expect(before.gmail?.accountEmail).toBeUndefined()

    await vault.set(
      { connector: "proton-mail", kind: "password", client: "none" },
      "synthetic-value-1"
    )
    await vault.set(
      { connector: "simplefin", kind: "api_key", client: "read" },
      "synthetic-value-2"
    )
    await vault.set(
      { connector: "gmail", kind: "refresh_token", client: "read" },
      "synthetic-value-3"
    )
    recordConnectorAccountEmail(s.db, "gmail", "owner@example.invalid")
    const after = await read()
    expect(after.stored).toMatchObject({
      "proton-mail": true,
      gmail: true,
      simplefin: true,
    })
    expect(after.stored["things"]).toBeUndefined()
    expect(after.gmail?.accountEmail).toBe("owner@example.invalid")
    expect(after.text).not.toMatch(/synthetic-value|token|secret/i)
  })

  it("leaves credentialStored out when the vault cannot be read (#1393)", async () => {
    signedPin(s.db, manifest("simplefin", MAIL_OPS))
    enrol(auth)
    const cookie = await signIn()
    const locked = new InMemoryVault()
    locked.get = () => Promise.reject(new Error("Keychain is locked"))
    state.vault = locked
    const reply = await call("GET", "/connector-settings", { cookie })
    expect(reply.status).toBe(200)
    const checked = validateGateConnectorSettings(reply.body)
    if (!checked.ok) throw new Error("connector settings invalid")
    expect(
      checked.value.connectors.find((c) => c.name === "simplefin")
    ).not.toHaveProperty("credentialStored")
  })
})

describe("phoneHandler: authenticated settings reads", () => {
  it("rejects every settings read without a valid session cookie", async () => {
    for (const path of [
      "/audit",
      "/audit/chain",
      "/audit/control",
      "/connector-settings",
      "/backup/status",
      "/passkeys",
    ]) {
      expect((await call("GET", path)).status, path).toBe(401)
    }
  })

  it("marks only the passkey that opened the session as current", async () => {
    const other = testAuthenticator()
    enrol(other)
    enrol(auth)
    const cookie = await signIn()
    const reply = await call("GET", "/passkeys", { cookie })
    const checked = validateGatePasskeyList(reply.body)
    if (!checked.ok) throw new Error("passkey list is invalid")
    const fingerprint = (id: string) =>
      createHash("sha256").update(id).digest("hex")
    expect(
      checked.value.passkeys.map((p) => [p.fingerprint, p.current])
    ).toEqual(
      expect.arrayContaining([
        [fingerprint(auth.credentialId), true],
        [fingerprint(other.credentialId), false],
      ])
    )
    expect(checked.value.passkeys.filter((p) => p.current)).toHaveLength(1)
  })

  it("returns live connector, passkey and chain state after login", async () => {
    enrol(auth)
    const cookie = await signIn()
    const connectors = await call("GET", "/connector-settings", { cookie })
    const checkedConnectors = validateGateConnectorSettings(connectors.body)
    expect(checkedConnectors.ok).toBe(true)
    if (!checkedConnectors.ok) throw new Error("connector settings are invalid")
    const mail = checkedConnectors.value.connectors.find(
      (connector) => connector.name === "mail"
    )
    expect(mail).toMatchObject({ enabled: true, scopes: ["write"] })
    expect(Date.parse(mail?.pinnedAt ?? "")).not.toBeNaN()

    const passkeys = await call("GET", "/passkeys", { cookie })
    const checkedPasskeys = validateGatePasskeyList(passkeys.body)
    expect(checkedPasskeys.ok).toBe(true)
    if (!checkedPasskeys.ok) throw new Error("passkey list is invalid")
    expect(checkedPasskeys.value.passkeys).toContainEqual({
      fingerprint: createHash("sha256").update(auth.credentialId).digest("hex"),
      createdAt: START.toISOString(),
      revokedAt: null,
      current: true,
      kind: "passkey",
    })

    const chain = await call("GET", "/audit/chain", { cookie })
    expect(validateGateAuditChainStatus(chain.body)).toMatchObject({ ok: true })

    append(s.db, {
      actor: "owner",
      action: "connector.enable",
      target: "settings",
      detailHash: payloadHash({ source: "test" }),
    })
    append(s.db, {
      actor: "gate",
      action: "pass.read",
      target: "settings",
      detailHash: payloadHash({ source: "test" }),
    })
    const audit = await call("GET", "/audit", { cookie })
    const checkedAudit = validateGateAuditPage(audit.body)
    expect(checkedAudit.ok).toBe(true)
    if (!checkedAudit.ok) throw new Error("audit page is invalid")
    expect(checkedAudit.value.entries).toContainEqual(
      expect.objectContaining({ actor: "owner", displayActor: "you" })
    )
    expect(checkedAudit.value.entries).toContainEqual(
      expect.objectContaining({ actor: "gate", displayActor: "gate" })
    )
  })

  describe("GET /audit/control", () => {
    it("reports an unenforced checkpoint to a signed-in owner", async () => {
      enrol(auth)
      const cookie = await signIn()
      const reply = await call("GET", "/audit/control", { cookie })
      expect(reply.status).toBe(200)
      expect(reply.body).toStrictEqual({ enforced: false })
    })

    it("reports the deny reason to a signed-in owner while the checkpoint is denied", async () => {
      enrol(auth)
      const cookie = await signIn()
      const store = new MemoryControlStore()
      store.locked = true
      const guard = attachControlCheckpoint(s.db, {
        store,
        schedule: () => () => undefined,
      })
      try {
        const denied = await call("GET", "/audit/control", { cookie })
        expect(denied.status).toBe(200)
        expect(validateGateControlStatus(denied.body)).toEqual({
          ok: true,
          value: { enforced: true, denied: "keychain_locked" },
        })
        // The phone listener's other session routes keep answering too.
        expect((await call("GET", "/approvals", { cookie })).status).toBe(200)
      } finally {
        guard.close()
      }
    })
  })

  describe("GET /backup/status", () => {
    let backupDir: string

    beforeEach(() => {
      backupDir = join(
        tmpdir(),
        `eido-phone-backup-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
      )
      mkdirSync(backupDir, { recursive: true })
    })

    afterEach(() => {
      rmSync(backupDir, { recursive: true, force: true })
    })

    it("requires a session cookie", async () => {
      const reply = await call("GET", "/backup/status")
      expect(reply.status).toBe(401)
    })

    it("returns never_run when the stamp file does not exist", async () => {
      enrol(auth)
      const cookie = await signIn()
      state = { ...state, backupStampPath: join(backupDir, "nonexistent") }

      const reply = await call("GET", "/backup/status", { cookie })
      expect(reply.status).toBe(200)
      expect(validateGateBackupStatus(reply.body)).toEqual({
        ok: true,
        value: { status: "never_run", lastSuccess: null },
      })
    })

    it("returns fresh when the snapshot is within 36 hours", async () => {
      enrol(auth)
      const cookie = await signIn()
      const stampPath = join(backupDir, "stamp")
      const stampTime = new Date(at.getTime() - 4 * 3600 * 1000)
      writeFileSync(stampPath, `${stampTime.toISOString()}\n`)
      state = { ...state, backupStampPath: stampPath }

      const reply = await call("GET", "/backup/status", { cookie })
      expect(reply.status).toBe(200)
      expect(validateGateBackupStatus(reply.body)).toEqual({
        ok: true,
        value: {
          status: "fresh",
          lastSuccess: stampTime.toISOString(),
        },
      })
    })

    it("returns stale when the snapshot is older than 36 hours", async () => {
      enrol(auth)
      const cookie = await signIn()
      const stampPath = join(backupDir, "stamp")
      const stampTime = new Date(at.getTime() - 40 * 3600 * 1000)
      writeFileSync(stampPath, `${stampTime.toISOString()}\n`)
      state = { ...state, backupStampPath: stampPath }

      const reply = await call("GET", "/backup/status", { cookie })
      expect(reply.status).toBe(200)
      expect(validateGateBackupStatus(reply.body)).toEqual({
        ok: true,
        value: {
          status: "stale",
          lastSuccess: stampTime.toISOString(),
        },
      })
    })
  })

  it("labels executor rows only for matching approved signatures already valid at that row", async () => {
    enrol(auth)
    const cookie = await signIn()
    const id = pendingSend()
    const beforeApproval = append(s.db, {
      actor: "executor",
      action: "execute",
      target: id,
      detailHash: payloadHash({ result: "before-approval" }),
      ts: new Date(START.getTime() - 1000).toISOString(),
    })
    at = new Date(START.getTime() + 2000)
    const preparedReply = await call("POST", `/approvals/${id}/nonce`, {
      cookie,
    })
    const prepared = validateGatePrepareApproval(preparedReply.body)
    if (!prepared.ok)
      throw new Error(
        `${JSON.stringify(preparedReply.body)}: ${prepared.errors.join("; ")}`
      )
    await call("POST", `/approvals/${id}/decision`, {
      cookie,
      body: {
        intentId: id,
        decision: "approved",
        nonce: prepared.value.nonce,
        assertion: assertion(
          auth,
          deviceChallenge(prepared.value.payloadHash, id, prepared.value.nonce)
        ),
      },
    })
    const afterApproval = append(s.db, {
      actor: "executor",
      action: "execute",
      target: id,
      detailHash: payloadHash({ result: "after-approval" }),
      ts: new Date(at.getTime() + 1000).toISOString(),
    })

    const otherId = pendingSend()
    const otherPreparedReply = await call(
      "POST",
      `/approvals/${otherId}/nonce`,
      { cookie }
    )
    const otherPrepared = validateGatePrepareApproval(otherPreparedReply.body)
    if (!otherPrepared.ok) throw new Error(otherPrepared.errors.join("; "))
    await call("POST", `/approvals/${otherId}/decision`, {
      cookie,
      body: {
        intentId: otherId,
        decision: "approved",
        nonce: otherPrepared.value.nonce,
        assertion: assertion(
          auth,
          deviceChallenge(
            otherPrepared.value.payloadHash,
            otherId,
            otherPrepared.value.nonce
          )
        ),
      },
    })
    s.db
      .prepare("UPDATE approvals SET bundle_hash = ? WHERE intent_id = ?")
      .run("0".repeat(64), otherId)
    const mismatched = append(s.db, {
      actor: "executor",
      action: "execute",
      target: otherId,
      detailHash: payloadHash({ result: "wrong-bundle" }),
      ts: new Date(at.getTime() + 1000).toISOString(),
    })

    const reply = await call("GET", "/audit", { cookie })
    const parsed = validateGateAuditPage(reply.body)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error("audit page is invalid")
    expect(
      parsed.value.entries.find((entry) => entry.seq === beforeApproval.seq)
    ).toMatchObject({ displayActor: "auto" })
    expect(
      parsed.value.entries.find((entry) => entry.seq === afterApproval.seq)
    ).toMatchObject({ displayActor: "you" })
    expect(
      parsed.value.entries.find((entry) => entry.seq === mismatched.seq)
    ).toMatchObject({ displayActor: "auto" })
  })

  it("does not label a signed rejection's executor row as the owner", async () => {
    enrol(auth)
    const cookie = await signIn()
    const id = pendingSend()
    const preparedReply = await call("POST", `/approvals/${id}/nonce`, {
      cookie,
    })
    const prepared = validateGatePrepareApproval(preparedReply.body)
    if (!prepared.ok) throw new Error(prepared.errors.join("; "))
    await call("POST", `/approvals/${id}/decision`, {
      cookie,
      body: { intentId: id, decision: "rejected" },
    })
    const signedAt = new Date().toISOString()
    s.db
      .prepare(
        "UPDATE approvals SET signature = ?, credential_id = ?, sign_count = 0, nonce = ? WHERE intent_id = ?"
      )
      .run("synthetic-signature", auth.credentialId, prepared.value.nonce, id)
    s.db
      .prepare("UPDATE approval_nonces SET used_at = ? WHERE nonce = ?")
      .run(signedAt, prepared.value.nonce)
    const execution = append(s.db, {
      actor: "executor",
      action: "execute",
      target: id,
      detailHash: payloadHash({ result: "rejected" }),
    })

    const reply = await call("GET", "/audit", { cookie })
    const parsed = validateGateAuditPage(reply.body)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error("audit page is invalid")
    expect(
      parsed.value.entries.find((entry) => entry.seq === execution.seq)
    ).toMatchObject({ displayActor: "auto" })
  })

  it("pages audit rows by seq and derives undo from execution records", async () => {
    enrol(auth)
    const cookie = await signIn()
    const firstPage = await call("GET", "/audit?limit=1", { cookie })
    const first = validateGateAuditPage(firstPage.body)
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error("audit page is invalid")
    expect(first.value.entries).toHaveLength(1)
    expect(first.value.nextBefore).toBeDefined()

    const priorPage = await call(
      "GET",
      `/audit?before=${first.value.nextBefore}&limit=1`,
      { cookie }
    )
    const prior = validateGateAuditPage(priorPage.body)
    expect(prior.ok).toBe(true)
    if (!prior.ok) throw new Error("audit cursor page is invalid")
    expect(prior.value.entries[0]?.seq).toBeLessThan(
      first.value.entries[0]?.seq ?? 0
    )

    const automatic = propose(s.db, s.policy, {
      intent: sample("email.archive"),
      origin: "reactive",
    })
    if (!automatic.ok) throw new Error("automatic intent was refused")
    const executed = append(s.db, {
      actor: "executor",
      action: "execute",
      target: automatic.intentId,
      detailHash: payloadHash({ result: "synthetic" }),
    })
    s.db
      .prepare("UPDATE intents SET state = 'executed' WHERE id = ?")
      .run(automatic.intentId)
    s.db
      .prepare(
        "INSERT INTO executions (intent_id, upstream_ref, result, inverse_op, audit_seq) VALUES (?, ?, ?, ?, ?)"
      )
      .run(automatic.intentId, "synthetic-ref", "{}", "{}", executed.seq)

    const completedUndo = append(s.db, {
      actor: "executor",
      action: "undo",
      target: automatic.intentId,
      detailHash: payloadHash({ result: "restored" }),
    })
    s.db
      .prepare(
        "INSERT INTO execution_undos (intent_id, upstream_ref, result, audit_seq) VALUES (?, ?, ?, ?)"
      )
      .run(automatic.intentId, "synthetic-ref", "{}", completedUndo.seq)

    const allRows = await call("GET", "/audit", { cookie })
    const parsed = validateGateAuditPage(allRows.body)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error("audit page is invalid")
    const executeRow = parsed.value.entries.find(
      (entry) => entry.seq === executed.seq
    )
    expect(executeRow).toMatchObject({ displayActor: "auto", undo: "done" })
  })

  it("marks a reversible automatic execution as undoable until an undo is recorded", async () => {
    enrol(auth)
    const cookie = await signIn()
    const automatic = propose(s.db, s.policy, {
      intent: sample("email.archive"),
      origin: "reactive",
    })
    if (!automatic.ok) throw new Error("automatic intent was refused")
    const executed = append(s.db, {
      actor: "executor",
      action: "execute",
      target: automatic.intentId,
      detailHash: payloadHash({ result: "synthetic" }),
    })
    s.db
      .prepare("UPDATE intents SET state = 'executed' WHERE id = ?")
      .run(automatic.intentId)
    s.db
      .prepare(
        "INSERT INTO executions (intent_id, upstream_ref, result, inverse_op, audit_seq) VALUES (?, ?, ?, ?, ?)"
      )
      .run(automatic.intentId, "synthetic-ref", "{}", "{}", executed.seq)

    const reply = await call("GET", "/audit", { cookie })
    const parsed = validateGateAuditPage(reply.body)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error("audit page is invalid")
    expect(
      parsed.value.entries.find((entry) => entry.seq === executed.seq)
    ).toMatchObject({ undo: "available" })
  })

  it("describes the execution and the decision, and leaves every other row without a description", async () => {
    enrol(auth)
    const cookie = await signIn()
    const automatic = propose(s.db, s.policy, {
      intent: sample("email.archive", { messageIds: ["m1", "m2", "m3"] }),
      origin: "reactive",
    })
    if (!automatic.ok) throw new Error("automatic intent was refused")
    const executed = append(s.db, {
      actor: "executor",
      action: "execute",
      target: automatic.intentId,
      detailHash: payloadHash({ result: "synthetic" }),
    })
    s.db
      .prepare(
        "INSERT INTO executions (intent_id, upstream_ref, result, inverse_op, audit_seq) VALUES (?, ?, ?, ?, ?)"
      )
      .run(automatic.intentId, "synthetic-ref", "{}", "{}", executed.seq)
    const undone = append(s.db, {
      actor: "executor",
      action: "undo",
      target: automatic.intentId,
      detailHash: payloadHash({ result: "restored" }),
    })

    const reply = await call("GET", "/audit", { cookie })
    const parsed = validateGateAuditPage(reply.body)
    if (!parsed.ok) throw new Error("audit page is invalid")
    const bySeq = (seq: number) =>
      parsed.value.entries.find((entry) => entry.seq === seq)
    expect(bySeq(executed.seq)?.description).toMatch(/^Archived 3 messages/)
    expect(bySeq(undone.seq)?.description).toBeUndefined()
    expect(
      parsed.value.entries
        .filter(
          (entry) =>
            entry.seq !== executed.seq && entry.description !== undefined
        )
        .map((entry) => [entry.action, entry.description])
    ).toEqual([["intent.transition", "Allowed by your rules"]])
  })

  it("rejects malformed and unsupported audit page query parameters", async () => {
    enrol(auth)
    const cookie = await signIn()
    expect((await call("GET", "/audit?limit=bad", { cookie })).status).toBe(400)
    expect((await call("GET", "/audit?limit=0", { cookie })).status).toBe(400)
    expect(
      (await call("GET", "/audit?limit=1&limit=2", { cookie })).status
    ).toBe(400)
    expect((await call("GET", "/audit?unknown=1", { cookie })).status).toBe(400)
  })
})

afterEach(() => {
  s.cleanup()
})

describe("the route table", () => {
  it.each([
    ["GET", "/approvals", "/approvals", ""],
    ["GET", "/approvals/abc/history", "/approvals/:id/history", "abc"],
    ["POST", "/approvals/a%2Fb/nonce", "/approvals/:id/nonce", "a/b"],
    ["POST", "/auth/login", "/auth/login", ""],
    ["POST", "/push/apns/remove", "/push/apns/remove", ""],
    ["POST", "/push/sub-1/remove", "/push/:id/remove", "sub-1"],
  ])("matches %s %s", (method, path, route, id) => {
    expect(matchRoute(method, path)).toMatchObject({
      route: { path: route },
      id,
    })
  })

  it.each([
    ["POST", "/approvals"],
    ["GET", "/approvals/abc/nonce"],
    ["POST", "/approvals//nonce"],
    ["POST", "/approvals/%E0%A4%A/nonce"],
    ["GET", "/approvals/abc/history/more"],
    // The first-pin ceremony is gone: the gate pins a first manifest itself (#1218).
    ["POST", "/connector-settings/gmail/pin"],
    ["POST", "/connector-settings/gmail/pin/decision"],
  ])("matches nothing for %s %s", (method, path) => {
    expect(matchRoute(method, path)).toBeUndefined()
  })

  it.each([
    ["/api/gate/approvals", "/approvals"],
    ["/api/gate", "/"],
    ["/api/gateway/approvals", undefined],
    ["/approvals", undefined],
  ])("reads %s below the /api/gate base path as %s", (path, local) => {
    expect(routePath(path, "/api/gate")).toBe(local)
  })
})

describe("phoneHandler: listener rules", () => {
  // The admin listener's routes (#78), the control listener's and the data plane's.
  const foreign: readonly (readonly [string, string])[] = [
    ["POST", "/enrolment-codes"],
    ["POST", "/enrollment-codes"],
    ["POST", "/passkey/register/options"],
    ["POST", "/passkey/register"],
    ["POST", "/credentials/revoke"],
    ["POST", "/policy"],
    ["POST", "/connectors/mail/pin"],
    ["POST", "/audit"],
    ["POST", "/intents"],
    ["GET", "/intents"],
    // File reads stay on the data plane; only the allowed-folder ceremony and list are here.
    ["POST", "/files"],
  ]

  it.each(foreign)("404s %s %s without a session", async (method, path) => {
    const reply = await call(method, path)
    expect([reply.status, code(reply)]).toEqual([404, "not_found"])
  })

  it.each(foreign)("404s %s %s with a valid session", async (method, path) => {
    enrol(auth)
    const cookie = await signIn()
    const reply = await call(method, path, { cookie })
    expect([reply.status, code(reply)]).toEqual([404, "not_found"])
  })

  it.each([
    ["another host", "evil.example.invalid"],
    ["no host", null],
  ])("answers 421 for %s", async (_name, host) => {
    const reply = await call("GET", "/passkey/status", { host })
    expect([reply.status, code(reply)]).toEqual([421, "misdirected_request"])
  })

  it("matches the Host header without regard to case", async () => {
    const reply = await call("GET", "/passkey/status", {
      host: HOST.toUpperCase(),
    })
    expect(reply.status).toBe(200)
  })

  it("serves only below its base path", async () => {
    const inside = await call("GET", "/api/gate/passkey/status", {
      basePath: "/api/gate",
    })
    const outside = await call("GET", "/passkey/status", {
      basePath: "/api/gate",
    })
    expect(inside.status).toBe(200)
    expect(outside.status).toBe(404)
  })

  it.each([
    ["no content type", null],
    ["a form", "application/x-www-form-urlencoded"],
    ["text", "text/plain"],
  ])("answers 415 for a POST with %s", async (_name, contentType) => {
    const reply = await call("POST", "/auth/login/options", { contentType })
    expect([reply.status, code(reply)]).toEqual([415, "unsupported_media_type"])
  })

  it("accepts application/json with a charset", async () => {
    const reply = await call("POST", "/auth/login/options", {
      contentType: "application/json; charset=utf-8",
    })
    expect(reply.status).toBe(200)
  })

  it("marks every answer no-store, errors included", async () => {
    const replies = await Promise.all([
      call("GET", "/passkey/status"),
      call("GET", "/approvals"),
      call("GET", "/nowhere"),
      call("GET", "/passkey/status", { host: "evil.example.invalid" }),
    ])
    expect(replies.map((reply) => reply.headers?.["cache-control"])).toEqual([
      "no-store",
      "no-store",
      "no-store",
      "no-store",
    ])
  })
})

describe("phoneHandler: session", () => {
  const gated: readonly (readonly [string, string])[] = [
    ["GET", "/approvals"],
    ["GET", "/approvals/x/history"],
    ["POST", "/approvals/x/nonce"],
    ["POST", "/approvals/x/decision"],
    ["POST", "/approvals/x/edit"],
    ["POST", "/executions/x/undo"],
    ["POST", "/executions/x/retry"],
    ["POST", "/executions/x/resolve"],
    ["GET", "/executions/not-run"],
    ["GET", "/executions/x/altered"],
    ["POST", "/executions/x/altered/resend"],
    ["POST", "/executions/x/altered/discard"],
    ["GET", "/file-roots"],
    ["POST", "/file-roots/prepare"],
    ["POST", "/file-roots/complete"],
  ]

  it.each(gated)(
    "401s %s %s without a session cookie",
    async (method, path) => {
      const reply = await call(method, path)
      expect([reply.status, code(reply)]).toEqual([401, "unauthenticated"])
    }
  )

  it("requires an empty body and configured undo before running it", async () => {
    enrol(auth)
    const cookie = await signIn()
    let calls = 0
    const undo = (): Promise<ExecutionResult> => {
      calls += 1
      return Promise.resolve({ ok: true, upstreamRef: null, result: {} })
    }
    const unknownField = await call("POST", "/executions/x/undo", {
      cookie,
      body: { inverse: {} },
      undo,
    })
    expect([unknownField.status, code(unknownField), calls]).toEqual([
      400,
      "invalid_request",
      0,
    ])

    const unavailable = await call("POST", "/executions/x/undo", {
      cookie,
      body: {},
    })
    expect([unavailable.status, code(unavailable), calls]).toEqual([
      503,
      "unavailable",
      0,
    ])

    const longId = await call("POST", `/executions/${"x".repeat(65)}/undo`, {
      cookie,
      body: {},
      undo,
    })
    expect([longId.status, code(longId), calls]).toEqual([
      400,
      "invalid_request",
      0,
    ])

    const reply = await call("POST", "/executions/x/undo", {
      cookie,
      body: {},
      undo,
    })
    expect(reply.status).toBe(200)
    expect(validateGateUndoResult(reply.body)).toMatchObject({
      ok: true,
      value: { id: "x", undone: true },
    })
    expect(calls).toBe(1)

    const failed = await call("POST", "/executions/y/undo", {
      cookie,
      body: {},
      undo: () => Promise.reject(new Error("secretmarker")),
    })
    expect([failed.status, code(failed)]).toEqual([503, "unavailable"])
    expect(JSON.stringify(failed.body)).not.toContain("secretmarker")
  })

  const UNDO_REFUSED = "this execution cannot be undone"
  const UNDO_FAILED = "undo could not be completed"
  const UNDO_UNKNOWN = "the undo may have run; its outcome is unknown"

  it.each([
    ["not_found", 404, "not_found", "no such execution"],
    ["undo_not_allowed", 409, "already_decided", UNDO_REFUSED],
    ["no_inverse", 409, "already_decided", UNDO_REFUSED],
    ["unsafe_inverse", 409, "already_decided", UNDO_REFUSED],
    ["invalid_inverse", 409, "already_decided", UNDO_REFUSED],
    ["record_mismatch", 409, "already_decided", UNDO_REFUSED],
    // The undo may have run (#922): never the 409 that says nothing moved.
    ["outcome_unresolved", 503, "unavailable", UNDO_UNKNOWN],
    ["outcome_unknown", 503, "unavailable", UNDO_UNKNOWN],
    ["changed_during_execution", 503, "unavailable", UNDO_UNKNOWN],
    ["upstream_error", 503, "unavailable", UNDO_FAILED],
    ["session_unavailable", 503, "unavailable", UNDO_FAILED],
    ["connector_unavailable", 503, "unavailable", UNDO_FAILED],
    ["connector_misconfigured", 503, "unavailable", UNDO_FAILED],
    ["unknown_writer", 503, "unavailable", UNDO_FAILED],
  ] as const)(
    "maps executor refusal %s to a bounded response",
    async (executorCode, status, errorCode, message) => {
      enrol(auth)
      const cookie = await signIn()
      const reply = await call(
        "POST",
        `/executions/undo-${executorCode}/undo`,
        {
          cookie,
          body: {},
          undo: () => Promise.resolve({ ok: false, code: executorCode }),
        }
      )
      expect([reply.status, code(reply)]).toEqual([status, errorCode])
      expect(reply.body).toEqual({ code: errorCode, message })
    }
  )

  it("does not call undo for a wrong host, bad content type, missing or expired session", async () => {
    enrol(auth)
    let calls = 0
    const undo = (): Promise<ExecutionResult> => {
      calls += 1
      return Promise.resolve({ ok: true, upstreamRef: null, result: {} })
    }
    const cookie = await signIn()
    const wrongHost = await call("POST", "/executions/x/undo", {
      host: "evil.example.invalid",
      cookie,
      body: {},
      undo,
    })
    const badContentType = await call("POST", "/executions/x/undo", {
      cookie,
      body: {},
      contentType: "text/plain",
      undo,
    })
    const missingSession = await call("POST", "/executions/x/undo", {
      body: {},
      undo,
    })
    at = new Date(at.getTime() + 365 * 24 * HOUR)
    const expiredSession = await call("POST", "/executions/x/undo", {
      cookie,
      body: {},
      undo,
    })
    expect([
      wrongHost.status,
      badContentType.status,
      missingSession.status,
      expiredSession.status,
      calls,
    ]).toEqual([421, 415, 401, 401, 0])
  })

  it.each(gated)(
    "401s %s %s with a cookie the gate did not issue",
    async (method, path) => {
      const reply = await call(method, path, {
        cookie: `eido_gate_session=${"A".repeat(43)}`,
      })
      expect(reply.status).toBe(401)
    }
  )

  // The web app's Auth0 sign-in (apps/web) sets its own `__session` cookie. It proves who
  // opened the web app, not who may decide; the gate must still demand its passkey session.
  it.each(gated)(
    "401s %s %s with only the web app's sign-in cookie",
    async (method, path) => {
      const reply = await call(method, path, {
        cookie: `__session=${"A".repeat(200)}`,
      })
      expect([reply.status, code(reply)]).toEqual([401, "unauthenticated"])
    }
  )

  // A web session cookie (eido_web_session) carries zero authority on /api/gate.
  // The gate reads only eido_gate_session.
  it.each(gated)(
    "401s %s %s with only the web session cookie",
    async (method, path) => {
      const reply = await call(method, path, {
        cookie: `${WEB_SESSION_COOKIE}=${"A".repeat(100)}`,
      })
      expect([reply.status, code(reply)]).toEqual([401, "unauthenticated"])
    }
  )

  it("offers the browser only the unrevoked passkeys at login and step-up", async () => {
    const offered = async (path: string, cookie?: string): Promise<unknown> => {
      const reply = await call("POST", path, { cookie })
      const parsed = validateGateLoginOptions(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      return parsed.value.allowCredentials
    }
    expect(await offered("/auth/login/options")).toBeUndefined()
    enrol(auth)
    const cookie = await signIn()
    s.db
      .prepare(
        "INSERT INTO credentials (credential_id, public_key, sign_count, created_at, revoked_at) VALUES ('revoked-passkey', 'k', 0, ?, ?)"
      )
      .run(START.toISOString(), START.toISOString())
    s.db
      .prepare(
        "INSERT INTO credentials (credential_id, public_key, sign_count, created_at, kind) VALUES ('device-key', 'k', 0, ?, 'device')"
      )
      .run(START.toISOString())
    expect(await offered("/auth/login/options")).toEqual([auth.credentialId])
    expect(await offered("/auth/step-up/options", cookie)).toEqual([
      auth.credentialId,
    ])
    expect(revokeCredential(s.db, "admin", auth.credentialId).ok).toBe(true)
    expect(await offered("/auth/login/options")).toBeUndefined()
  })

  it("sets both the gate and web session cookies on login (#678)", async () => {
    enrol(auth)
    const options = await call("POST", "/auth/login/options")
    const parsed = validateGateLoginOptions(options.body)
    if (!parsed.ok) throw new Error(parsed.errors.join("; "))
    expect(parsed.value.rpId).toBe(WEBAUTHN.rpId)
    expect(parsed.value.expiresAt).toBe("2026-10-19T08:05:00.000Z")
    const reply = await call("POST", "/auth/login", {
      body: { assertion: assertion(auth, parsed.value.challenge) },
    })
    expect(reply.status).toBe(200)
    expect(validateGateSession(reply.body)).toEqual({
      ok: true,
      value: { expiresAt: "2026-10-19T20:00:00.000Z" },
    })
    const rawCookies = reply.headers?.["set-cookie"]
    const cookies: readonly string[] =
      typeof rawCookies === "string" ? [rawCookies] : (rawCookies ?? [])
    expect(cookies).toHaveLength(2)
    expect(cookies[0]).toMatch(
      /^eido_gate_session=[A-Za-z0-9_-]{43}; Max-Age=2592000; Path=\/api\/gate; HttpOnly; Secure; SameSite=Strict$/
    )
    expect(cookies[1]).toMatch(
      /^eido_web_session=[A-Za-z0-9._-]+; Max-Age=43200; Path=\/; HttpOnly; Secure; SameSite=Lax$/
    )

    // Verify the web session token
    const secondCookie = cookies[1] ?? ""
    const webToken = secondCookie.split(";")[0]?.split("=")[1] ?? ""
    const pubKey = getWebSessionPublicKey(s.db)
    const verified = verifyWebSession(webToken, pubKey, () => at)
    expect(verified).toEqual({
      ok: true,
      payload: {
        sub: auth.credentialId,
        role: "owner",
        iat: Math.floor(START.getTime() / 1000),
        exp: Math.floor(new Date("2026-10-19T20:00:00.000Z").getTime() / 1000),
      },
    })
  })

  it("POST /auth/logout invalidates session and elevation, audits session.logged_out, and clears both cookies (#678)", async () => {
    enrol(auth)
    const cookie = await signIn()
    // Step up
    const stepUpOpts = await call("POST", "/auth/step-up/options", { cookie })
    const parsedOpts = validateGateLoginOptions(stepUpOpts.body)
    if (!parsedOpts.ok) throw new Error("step up options failed")
    const steppedUp = await call("POST", "/auth/step-up", {
      cookie,
      body: {
        assertion: assertion(auth, parsedOpts.value.challenge, {
          signCount: 1,
        }),
      },
    })
    expect(steppedUp.status).toBe(200)
    expect((await call("GET", "/auth/step-up", { cookie })).body).toEqual({
      expiresAt: "2026-10-19T08:05:00.000Z",
    })

    // Log out
    const logout = await call("POST", "/auth/logout", { cookie, body: {} })
    expect(logout.status).toBe(200)
    expect(logout.body).toEqual({ ok: true })
    const rawCookies = logout.headers?.["set-cookie"]
    const cookies = Array.isArray(rawCookies) ? rawCookies : [rawCookies ?? ""]
    expect(cookies).toEqual([
      "eido_gate_session=; Max-Age=0; Path=/api/gate; HttpOnly; Secure; SameSite=Strict",
      "eido_web_session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
    ])

    // Subsequent authenticated reads 401
    expect((await call("GET", "/approvals", { cookie })).status).toBe(401)
    expect((await call("GET", "/auth/step-up", { cookie })).status).toBe(401)

    // Audited with hashes only
    const lastAudit = auditRows(s.db).at(-1)
    expect(lastAudit?.action).toBe("session.logged_out")
    expect(lastAudit?.actor).toBe("approver")
    expect(lastAudit?.target).toBe("session")
  })

  it("lets a session in until 12 hours after login, then 401s", async () => {
    enrol(auth)
    const cookie = await signIn()
    at = new Date(START.getTime() + 12 * HOUR - 1)
    expect((await call("GET", "/approvals", { cookie })).status).toBe(200)
    at = new Date(START.getTime() + 12 * HOUR)
    expect((await call("GET", "/approvals", { cookie })).status).toBe(401)
  })

  it("answers 401 when the passkey is revoked while the body is on its way", async () => {
    enrol(auth)
    const cookie = await signIn()
    const narrow = (whileSending?: () => void) =>
      call("POST", "/control/narrow", { cookie, body: {}, whileSending })
    expect((await narrow()).status).toBe(400)
    const late = await narrow(() => {
      revokeCredential(s.db, "admin", auth.credentialId)
    })
    expect(late.status).toBe(401)
  })

  it("refuses a login signed over a challenge it did not issue", async () => {
    enrol(auth)
    const reply = await call("POST", "/auth/login", {
      body: { assertion: assertion(auth, "A".repeat(43)) },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(reply.headers?.["set-cookie"]).toBeUndefined()
  })

  it.each([
    ["not JSON", { ok: true, text: "{" } as const, 400, "invalid_request"],
    ["over 1 MiB", { ok: false } as const, 413, "invalid_request"],
    [
      "not a login request",
      { ok: true, text: "{}" } as const,
      400,
      "invalid_request",
    ],
  ])("refuses a login body that is %s", async (_name, raw, status, error) => {
    const reply = await call("POST", "/auth/login", { raw })
    expect([reply.status, code(reply)]).toEqual([status, error])
  })

  it("reports enrolment and the session's end on the credential status route", async () => {
    const before = await call("GET", "/passkey/status")
    expect(validateGateCredentialStatus(before.body)).toEqual({
      ok: true,
      value: {
        enrolled: false,
        revoked: false,
        sessionExpiresAt: null,
        cookieKeyStands: false,
      },
    })
    enrol(auth)
    const cookie = await signIn()
    const after = await call("GET", "/passkey/status", { cookie })
    expect(after.body).toEqual({
      enrolled: true,
      revoked: false,
      sessionExpiresAt: "2026-10-19T20:00:00.000Z",
      cookieKeyStands: true,
      allowCredentials: [auth.credentialId],
    })
  })

  it("tells a cookie whose session ran out whether its own passkey still stands", async () => {
    enrol(auth)
    const other = testAuthenticator()
    enrol(other)
    const cookie = await signIn()
    const read = async (sent = cookie) =>
      (await call("GET", "/passkey/status", { cookie: sent })).body
    at = new Date(at.getTime() + SESSION_TTL_MS)
    expect(await read()).toMatchObject({
      sessionExpiresAt: null,
      cookieKeyStands: true,
    })
    expect(await read("eido_gate_session=unknown")).toMatchObject({
      cookieKeyStands: false,
    })
    // The other passkey still stands, so nothing else in the answer tells.
    expect(revokeCredential(s.db, "admin", auth.credentialId).ok).toBe(true)
    expect(await read()).toMatchObject({
      enrolled: true,
      revoked: false,
      cookieKeyStands: false,
    })
  })

  it("no longer knows the cookie of a session that was signed out", async () => {
    enrol(auth)
    const cookie = await signIn()
    await call("POST", "/auth/logout", { cookie, body: {} })
    expect(
      (await call("GET", "/passkey/status", { cookie })).body
    ).toMatchObject({ enrolled: true, cookieKeyStands: false })
  })

  it("reports a revoked passkey apart from one never enrolled", async () => {
    enrol(auth)
    expect(revokeCredential(s.db, "admin", auth.credentialId).ok).toBe(true)
    const reply = await call("GET", "/passkey/status")
    expect(reply.body).toEqual({
      enrolled: false,
      revoked: true,
      sessionExpiresAt: null,
      cookieKeyStands: false,
    })
  })
})

describe("phoneHandler: approvals", () => {
  let cookie: string

  beforeEach(async () => {
    enrol(auth)
    cookie = await signIn()
  })

  async function prepare(id: string): Promise<{
    payload: string
    payloadHash: string
    nonce: string
  }> {
    const reply = await call("POST", `/approvals/${id}/nonce`, { cookie })
    const parsed = validateGatePrepareApproval(reply.body)
    if (!parsed.ok) throw new Error(`prepare: ${JSON.stringify(reply.body)}`)
    return parsed.value
  }

  async function approve(
    id: string,
    execute?: (id: string) => Promise<ExecutionResult>
  ): Promise<Reply> {
    const prepared = await prepare(id)
    return call("POST", `/approvals/${id}/decision`, {
      cookie,
      execute,
      body: {
        intentId: id,
        decision: "approved",
        nonce: prepared.nonce,
        assertion: assertion(
          auth,
          deviceChallenge(prepared.payloadHash, id, prepared.nonce),
          { signCount: 0 }
        ),
      },
    })
  }

  it("lists pending intents with their rationale", async () => {
    const id = pendingSend({ rationale: "lorem ipsum dolor" })
    const reply = await call("GET", "/approvals", { cookie })
    const parsed = validateGatePendingIntentList(reply.body)
    if (!parsed.ok) throw new Error(parsed.errors.join("; "))
    expect(parsed.value.intents).toEqual([
      expect.objectContaining({
        id,
        kind: "email.send",
        origin: "reactive",
        rationale: "lorem ipsum dolor",
      }),
    ])
  })

  it("lists confirm.field pending intents with title and subtitle", async () => {
    const id = pendingConfirmField({
      field: "amount",
      value: {
        raw: "$250.00",
        typed: { amount_minor: 25000, currency: "USD" },
      },
      documentTitle: "Water Bill",
      documentSource: "a scan",
      confidence: 0.71,
    })
    const reply = await call("GET", "/approvals", { cookie })
    const parsed = validateGatePendingIntentList(reply.body)
    if (!parsed.ok) throw new Error(parsed.errors.join("; "))
    expect(parsed.value.intents).toEqual([
      expect.objectContaining({
        id,
        kind: "confirm.field",
        title: "Confirm Water Bill amount: $250.00",
        subtitle: "Read from a scan · 71% sure",
      }),
    ])
  })

  it("names the owner's own to-dos, reminders and events in the list", async () => {
    const apple = validateConnectorManifest(
      structuredClone(REVIEWED_MANIFESTS[APPLE_CONNECTOR])
    )
    if (!apple.ok) throw new Error(apple.errors.join("; "))
    signedPin(s.db, apple.value)
    const proposed = (intent: Intent) => {
      const result = propose(s.db, s.policy, { intent, origin: "proactive" })
      if (!result.ok || result.state !== "pending")
        throw new Error("not pending")
      return result.intentId
    }
    const complete = proposed(sample("things.complete_todo", { id: "todo-7" }))
    const rename = proposed(
      sample("things.update_todo", { id: "todo-8", title: "Buy blue paint" })
    )
    const capture = proposed({
      kind: "things.add_todo",
      args: { text: "  Order seeds\nfor spring" },
    })
    const reminder = proposed(
      sample("apple.reminder_create", { title: "Return the ladder" })
    )
    const mail = pendingSend({ subject: "Not in the list" })
    const reply = await call("GET", "/approvals", { cookie })
    const parsed = validateGatePendingIntentList(reply.body)
    if (!parsed.ok) throw new Error(parsed.errors.join("; "))
    expect(
      Object.fromEntries(
        parsed.value.intents.map(({ id, title, thingsTodoId }) => [
          id,
          { title, thingsTodoId },
        ])
      )
    ).toEqual({
      [complete]: { title: undefined, thingsTodoId: "todo-7" },
      [rename]: { title: "Buy blue paint", thingsTodoId: "todo-8" },
      [capture]: { title: "Order seeds", thingsTodoId: undefined },
      [reminder]: { title: "Return the ladder", thingsTodoId: undefined },
      [mail]: {
        title: "Email to someone@example.com",
        thingsTodoId: undefined,
      },
    })
    expect(JSON.stringify(reply.body)).not.toContain("Not in the list")
    // Core's list, over the data socket, carries none of it.
    expect(JSON.stringify(pendingIntents(s.db))).not.toMatch(
      /todo-7|blue paint|Order seeds|ladder|someone@example/
    )
  })

  it("says who a waiting email goes to and which file it is, and only on the phone's list", async () => {
    const DANA = "dana@example.invalid"
    const others = ["b@example.invalid", "c@example.invalid"]
    const words = { subject: "Secret plan", body: "Whisper this" }
    const long = `${"n".repeat(280)}@example.invalid`
    const cases: [Intent, string | undefined][] = [
      [
        { kind: "email.send", args: { to: [DANA, ...others], ...words } },
        `Email to ${DANA} and 2 more`,
      ],
      [
        // Who only gets a copy counts too, seen by the others or not.
        {
          kind: "email.send",
          args: {
            to: [DANA],
            cc: others,
            bcc: ["d@example.invalid"],
            ...words,
          },
        },
        `Email to ${DANA} and 3 more`,
      ],
      [
        { kind: "email.draft", args: { to: [DANA], ...words } },
        `Draft to ${DANA}`,
      ],
      [{ kind: "email.draft", args: { to: [], ...words } }, undefined],
      [
        sample("email.reply", { to: ["b@example.invalid"] }),
        "Reply to b@example.invalid",
      ],
      [
        sample("email.forward", { to: [long] }),
        `Forward to ${"n".repeat(200)}\u2026`,
      ],
      [
        sample("file.create", {
          path: "notes/plan.md",
          content: "Hush",
        }),
        "Create plan.md",
      ],
      [
        sample("file.rename", {
          path: "in/scan\u200b.pdf",
          newName: "Tax letter.pdf",
        }),
        "Rename scan\ufffd.pdf",
      ],
      [
        sample("file.move", {
          path: "in/bill.pdf",
          toPath: "2026/bill.pdf",
        }),
        "Move bill.pdf",
      ],
      [sample("file.delete", { path: "in/old.pdf" }), "Move old.pdf to trash"],
    ]
    await signedFileRoots(s.db, {
      roots: [
        {
          id: "notes",
          root: { path: "/synthetic", dev: "1", ino: "2", trashDir: ".trash" },
        },
      ],
    })
    const ids = cases.map(([intent]) => {
      const result = propose(s.db, s.policy, {
        intent,
        origin: "reactive",
        // Everything waits with one of these, a draft too.
        injection: { reasons: ["fence-tag"] },
      })
      if (!result.ok || result.state !== "pending")
        throw new Error("not pending")
      return result.intentId
    })
    const reply = await call("GET", "/approvals", { cookie })
    const parsed = validateGatePendingIntentList(reply.body)
    if (!parsed.ok) throw new Error(parsed.errors.join("; "))
    const titles = new Map(
      parsed.value.intents.map(({ id, title }) => [id, title])
    )
    expect(ids.map((id) => titles.get(id))).toEqual(
      cases.map(([, title]) => title)
    )
    // What it says and what a file becomes are read in the approval.
    expect(JSON.stringify(reply.body)).not.toMatch(
      /Secret plan|Whisper|Hush|Tax letter|2026\/bill/
    )
    // Core's list names only a file to be trashed, as it did before.
    expect(JSON.stringify(pendingIntents(s.db))).not.toMatch(
      /example\.invalid|scan|bill\.pdf|plan\.md/
    )
  })

  it("says when a proposed new event would be, and only on the phone's list", async () => {
    const apple = validateConnectorManifest(
      structuredClone(REVIEWED_MANIFESTS[APPLE_CONNECTOR])
    )
    if (!apple.ok) throw new Error(apple.errors.join("; "))
    signedPin(s.db, apple.value)
    const proposed = (intent: Intent) => {
      const result = propose(s.db, s.policy, { intent, origin: "proactive" })
      if (!result.ok) throw new Error("not proposed")
      return result.intentId
    }
    const event = {
      start: "2026-11-02T10:00:00.000Z",
      end: "2026-11-02T11:00:00.000Z",
      allDay: false,
    }
    const added = proposed(sample("apple.event_create", event))
    const changed = proposed(sample("apple.event_update", event))
    const other = proposed(sample("things.complete_todo", { id: "todo-1" }))
    const reply = await call("GET", "/approvals", { cookie })
    const parsed = validateGatePendingIntentList(reply.body)
    if (!parsed.ok) throw new Error(parsed.errors.join("; "))
    expect(
      Object.fromEntries(parsed.value.intents.map((i) => [i.id, i.event]))
    ).toEqual({ [added]: event, [changed]: undefined, [other]: undefined })
    expect(JSON.stringify(pendingIntents(s.db))).not.toContain("2026-11-02")
  })

  it("says which waiting proposals a remote assistant made, and only on the phone's list", async () => {
    const remote = propose(s.db, s.policy, {
      intent: sample("things.complete_todo", { id: "todo-1" }),
      origin: "reactive",
      party: "claude",
    })
    const own = propose(s.db, s.policy, {
      intent: sample("things.complete_todo", { id: "todo-2" }),
      origin: "reactive",
    })
    if (!remote.ok || !own.ok) throw new Error("not proposed")
    const reply = await call("GET", "/approvals", { cookie })
    const parsed = validateGatePendingIntentList(reply.body)
    if (!parsed.ok) throw new Error(parsed.errors.join("; "))
    expect(
      parsed.value.intents.map(({ id, rationaleFrom }) => [id, rationaleFrom])
    ).toEqual([
      [remote.intentId, "gate"],
      [own.intentId, undefined],
    ])
    expect(JSON.stringify(pendingIntents(s.db))).not.toContain("rationaleFrom")
  })

  it("prepares the card: payload, its hash, a nonce, the sources and the rationale", async () => {
    const id = pendingSend({ rationale: "lorem ipsum dolor" })
    const reply = await call("POST", `/approvals/${id}/nonce`, { cookie })
    const parsed = validateGatePrepareApproval(reply.body)
    if (!parsed.ok) throw new Error(parsed.errors.join("; "))
    const card = parsed.value
    expect(card).toMatchObject({
      intentId: id,
      kind: "email.send",
      origin: "reactive",
      state: "pending",
      contextPackId: "pack-1",
      documentIds: ["doc-1", "doc-2"],
      rationale: "lorem ipsum dolor",
    })
    expect(card.editedFrom).toBeUndefined()
    expect(card.payloadHash).toBe(
      createHash("sha256").update(card.payload, "utf8").digest("hex")
    )
    expect(card.payload).not.toContain("lorem ipsum dolor")
    expect(reply.body).not.toHaveProperty("challenge")
  })

  it("names the sentence of the gate's own note that warns, and none in a model's note", async () => {
    const warning = "this same email was already sent once, or may have been."
    const prepare = async (party: "claude" | "eido") => {
      const made = propose(s.db, s.policy, {
        intent: sample("things.complete_todo", { id: `todo-${party}` }),
        origin: "reactive",
        party,
        // As an older version of eido stored it, in other letter case.
        rationale: `Proposed. ${warning}`,
      })
      if (!made.ok) throw new Error("not proposed")
      const reply = await call("POST", `/approvals/${made.intentId}/nonce`, {
        cookie,
      })
      const parsed = validateGatePrepareApproval(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      return parsed.value
    }
    expect(await prepare("claude")).toMatchObject({
      rationaleFrom: "gate",
      warnings: [warning],
    })
    expect(await prepare("eido")).not.toHaveProperty("warnings")
  })

  describe("injection flag", () => {
    const flag: GateIntentInjection = {
      reasons: ["template-marker", "hidden-characters"],
    }

    it("lists a flagged intent with its reasons and a clean one without the field", async () => {
      const flagged = pendingSend({ injection: flag })
      const clean = pendingSend({ subject: "Clean" })
      const reply = await call("GET", "/approvals", { cookie })
      const parsed = validateGatePendingIntentList(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      const byId = new Map(parsed.value.intents.map((i) => [i.id, i]))
      expect(byId.get(flagged)?.injection).toEqual(flag)
      expect(byId.get(clean)).not.toHaveProperty("injection")
    })

    it("puts the reasons on the prepared card and leaves them out of the payload hash", async () => {
      const card = async (id: string) => {
        const reply = await call("POST", `/approvals/${id}/nonce`, { cookie })
        const parsed = validateGatePrepareApproval(reply.body)
        if (!parsed.ok) throw new Error(parsed.errors.join("; "))
        return parsed.value
      }
      const flagged = await card(pendingSend({ injection: flag }))
      const clean = await card(pendingSend())
      expect(flagged.injection).toEqual(flag)
      expect(clean).not.toHaveProperty("injection")
      expect(flagged.payloadHash).toBe(clean.payloadHash)
      expect(flagged.payload).not.toContain("template-marker")
    })

    it("keeps the flag on the card of an edited intent", async () => {
      const original = pendingSend({ injection: flag })
      const reply = await call("POST", `/approvals/${original}/edit`, {
        cookie,
        body: { intent: sample("email.send", { subject: "Edited" }) },
      })
      const parsed = validateGatePrepareApproval(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      expect(parsed.value.injection).toEqual(flag)
    })
  })

  it("leaves the rationale out of the payload hash", async () => {
    const withNote = await prepare(pendingSend({ rationale: "lorem ipsum" }))
    const without = await prepare(pendingSend())
    expect(withNote.payloadHash).toBe(without.payloadHash)
    expect(without).not.toHaveProperty("rationale")
  })

  it("issues a new nonce on each prepare", async () => {
    const id = pendingSend()
    const first = await prepare(id)
    const second = await prepare(id)
    expect(second.nonce).not.toBe(first.nonce)
  })

  it("404s a prepare for an unknown intent and 409s one already decided", async () => {
    const unknown = await call("POST", "/approvals/nope/nonce", { cookie })
    expect([unknown.status, code(unknown)]).toEqual([404, "not_found"])
    const id = pendingSend()
    await call("POST", `/approvals/${id}/decision`, {
      cookie,
      body: { intentId: id, decision: "rejected" },
    })
    const decided = await call("POST", `/approvals/${id}/nonce`, { cookie })
    expect([decided.status, code(decided)]).toEqual([409, "already_decided"])
  })

  describe("execution outcome of an approval (#913)", () => {
    it("says executed when the write ran", async () => {
      const id = pendingSend()
      const reply = await approve(id, () =>
        Promise.resolve({ ok: true, upstreamRef: null, result: null })
      )
      expect(reply.body).toEqual({
        intentId: id,
        state: "approved",
        nudge: false,
        execution: "executed",
      })
    })

    it.each([
      ["session_unavailable", "refused"],
      ["connector_unavailable", "refused"],
      ["outcome_unknown", "unknown"],
      ["outcome_unresolved", "unknown"],
      // The call had returned, so the write may have been sent and nothing was recorded for it.
      ["changed_during_execution", "unknown"],
    ] as const)("says %s means %s", async (executorCode, execution) => {
      const id = pendingSend()
      const reply = await approve(id, () =>
        Promise.resolve({ ok: false, code: executorCode })
      )
      expect(validateGateDecisionResult(reply.body)).toEqual({
        ok: true,
        value: { intentId: id, state: "approved", nudge: false, execution },
      })
    })

    it("says failed when the executor moved the intent to failed", async () => {
      const id = pendingSend()
      const reply = await approve(id, (intent) => {
        s.db
          .prepare("UPDATE intents SET state = 'failed' WHERE id = ?")
          .run(intent)
        return Promise.resolve({ ok: false, code: "upstream_error" })
      })
      expect(reply.body).toMatchObject({
        state: "approved",
        execution: "failed",
      })
    })

    describe("push for a write that did not run (#952)", () => {
      const notifyExecution = vi.fn<(outcome: string) => Promise<void>>(() =>
        Promise.resolve()
      )
      beforeEach(() => {
        notifyExecution.mockReset()
        notifyExecution.mockImplementation(() => Promise.resolve())
        state.push = {
          publicKey: () => Promise.resolve("synthetic-public-key"),
          notifyPending: () => undefined,
          notifyRecovery: () => Promise.resolve(),
          notifyExecution,
          probe: () => Promise.resolve([]),
        }
      })

      it.each([
        ["session_unavailable", "refused"],
        ["outcome_unknown", "unknown"],
        ["changed_during_execution", "unknown"],
      ] as const)(
        "pushes the outcome when a decision's write ends %s",
        async (executorCode, outcome) => {
          const id = pendingSend()
          await approve(id, () =>
            Promise.resolve({ ok: false, code: executorCode })
          )
          expect(notifyExecution.mock.calls).toEqual([[outcome]])
        }
      )

      it("pushes failed when the executor moved the intent to failed", async () => {
        const id = pendingSend()
        await approve(id, (intent) => {
          s.db
            .prepare("UPDATE intents SET state = 'failed' WHERE id = ?")
            .run(intent)
          return Promise.resolve({ ok: false, code: "upstream_error" })
        })
        expect(notifyExecution.mock.calls).toEqual([["failed"]])
      })

      it("sends no push when the write ran", async () => {
        const id = pendingSend()
        await approve(id, () =>
          Promise.resolve({ ok: true, upstreamRef: null, result: null })
        )
        expect(notifyExecution).not.toHaveBeenCalled()
      })

      it("sends no push for an approval that runs nothing", async () => {
        const id = pendingSend()
        await approve(id)
        expect(notifyExecution).not.toHaveBeenCalled()
      })

      it("pushes when a retry's write is refused again, and not when it runs", async () => {
        const refused = pendingSend()
        s.db
          .prepare("UPDATE intents SET state = 'approved' WHERE id = ?")
          .run(refused)
        await call("POST", `/executions/${refused}/retry`, {
          cookie,
          body: {},
          execute: () =>
            Promise.resolve({ ok: false, code: "session_unavailable" }),
        })
        expect(notifyExecution.mock.calls).toEqual([["refused"]])

        const ran = pendingSend()
        s.db
          .prepare("UPDATE intents SET state = 'approved' WHERE id = ?")
          .run(ran)
        await call("POST", `/executions/${ran}/retry`, {
          cookie,
          body: {},
          execute: () =>
            Promise.resolve({ ok: true, upstreamRef: null, result: null }),
        })
        expect(notifyExecution).toHaveBeenCalledTimes(1)
      })

      it("still answers with the outcome when the push cannot be sent", async () => {
        notifyExecution.mockRejectedValue(new Error("push service down"))
        const id = pendingSend()
        const reply = await approve(id, () =>
          Promise.resolve({ ok: false, code: "outcome_unknown" })
        )
        expect(reply.body).toMatchObject({ execution: "unknown" })
      })
    })

    it("answers a retry with 409 while the decision's own execution is still running", async () => {
      const id = pendingSend()
      let release: () => void = () => undefined
      const deciding = approve(
        id,
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve({ ok: true, upstreamRef: null, result: null })
          })
      )
      await new Promise((resolve) => setTimeout(resolve, 20))
      const execute = vi.fn(() =>
        Promise.resolve({ ok: true, upstreamRef: null, result: null } as const)
      )
      const raced = await call("POST", `/executions/${id}/retry`, {
        cookie,
        body: {},
        execute,
      })
      expect([raced.status, code(raced)]).toEqual([409, "already_decided"])
      expect(execute).not.toHaveBeenCalled()
      release()
      expect((await deciding).body).toMatchObject({ execution: "executed" })
    })

    it("leaves execution out when no executor is configured", async () => {
      const id = pendingSend()
      const reply = await approve(id)
      expect(reply.body).toEqual({
        intentId: id,
        state: "approved",
        nudge: false,
      })
    })
  })

  describe("POST /executions/:id/retry (#913)", () => {
    function approvedIntent(): string {
      const id = pendingSend()
      s.db.prepare("UPDATE intents SET state = 'approved' WHERE id = ?").run(id)
      return id
    }
    const retryCall = (
      id: string,
      options: {
        body?: unknown
        execute?: (id: string) => Promise<ExecutionResult>
      } = {}
    ) =>
      call("POST", `/executions/${id}/retry`, {
        cookie,
        body: "body" in options ? options.body : {},
        ...(options.execute === undefined ? {} : { execute: options.execute }),
      })

    it("runs the approved write and answers with the outcome", async () => {
      const id = approvedIntent()
      const ran: string[] = []
      const reply = await retryCall(id, {
        execute: (intent) => {
          ran.push(intent)
          return Promise.resolve({ ok: true, upstreamRef: null, result: null })
        },
      })
      expect(reply.status).toBe(200)
      expect(validateGateRetryResult(reply.body)).toEqual({
        ok: true,
        value: { id, execution: "executed" },
      })
      expect(ran).toEqual([id])
    })

    it("answers refused when the executor still cannot reach the bridge", async () => {
      const id = approvedIntent()
      const reply = await retryCall(id, {
        execute: () =>
          Promise.resolve({ ok: false, code: "session_unavailable" }),
      })
      expect(reply.body).toEqual({ id, execution: "refused" })
    })

    it.each(["pending", "rejected", "executed", "failed"])(
      "409s an intent in state %s without running anything",
      async (intentState) => {
        const id = pendingSend()
        s.db
          .prepare("UPDATE intents SET state = ? WHERE id = ?")
          .run(intentState, id)
        const execute = vi.fn(() =>
          Promise.resolve({
            ok: true,
            upstreamRef: null,
            result: null,
          } as const)
        )
        const reply = await retryCall(id, { execute })
        expect([reply.status, code(reply)]).toEqual([409, "already_decided"])
        expect(execute).not.toHaveBeenCalled()
      }
    )

    it("404s an unknown intent", async () => {
      const reply = await retryCall("nope", {
        execute: () => Promise.reject(new Error("must not run")),
      })
      expect([reply.status, code(reply)]).toEqual([404, "not_found"])
    })

    it("400s an id longer than 64 characters", async () => {
      const reply = await retryCall("x".repeat(65), {
        execute: () => Promise.reject(new Error("must not run")),
      })
      expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
    })

    it.each([[{ force: true }], [[]], ["text"], [null]])(
      "400s a body that is not an empty object (%j)",
      async (body) => {
        const id = approvedIntent()
        const execute = vi.fn(() =>
          Promise.resolve({
            ok: true,
            upstreamRef: null,
            result: null,
          } as const)
        )
        const reply = await retryCall(id, { body, execute })
        expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
        expect(execute).not.toHaveBeenCalled()
      }
    )

    it("503s without an executor", async () => {
      const id = approvedIntent()
      const reply = await retryCall(id)
      expect([reply.status, code(reply)]).toEqual([503, "unavailable"])
    })

    it("503s with a bounded message when the executor throws", async () => {
      const id = approvedIntent()
      const reply = await retryCall(id, {
        execute: () => Promise.reject(new Error("secretmarker")),
      })
      expect([reply.status, code(reply)]).toEqual([503, "unavailable"])
      expect(JSON.stringify(reply.body)).not.toContain("secretmarker")
      const again = await retryCall(id, {
        execute: () =>
          Promise.resolve({ ok: true, upstreamRef: null, result: null }),
      })
      expect(again.status).toBe(200)
    })

    it("refuses a second retry of the same intent while the first is running", async () => {
      const id = approvedIntent()
      let release: () => void = () => undefined
      const first = retryCall(id, {
        execute: () =>
          new Promise((resolve) => {
            release = () =>
              resolve({ ok: true, upstreamRef: null, result: null })
          }),
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const second = await retryCall(id, {
        execute: () => Promise.reject(new Error("must not run")),
      })
      expect([second.status, code(second)]).toEqual([409, "already_decided"])
      release()
      expect((await first).status).toBe(200)
    })
  })

  it("approves an intent signed over the prepared challenge", async () => {
    const id = pendingSend()
    const reply = await approve(id)
    expect(reply.status).toBe(200)
    expect(validateGateDecisionResult(reply.body)).toEqual({
      ok: true,
      value: { intentId: id, state: "approved", nudge: false },
    })
    expect(intentState(id)).toBe("approved")
  })

  it("approves confirm.field without WebAuthn assertion", async () => {
    const id = pendingConfirmField()
    const reply = await call("POST", `/approvals/${id}/decision`, {
      cookie,
      body: {
        intentId: id,
        decision: "approved",
        ...shownNow(s.db, id),
      },
    })
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({
      intentId: id,
      state: "approved",
      nudge: false,
    })
    expect(intentState(id)).toBe("approved")
  })

  it("does not take an answer that names no payload", async () => {
    const id = pendingConfirmField()
    const reply = await call("POST", `/approvals/${id}/decision`, {
      cookie,
      body: { intentId: id, decision: "approved" },
    })
    expect(reply.status).toBe(400)
    expect(intentState(id)).toBe("pending")
  })

  it("never lets a session-only confirm.field approval reach the executor's egress", async () => {
    const id = pendingConfirmField()
    await call("POST", `/approvals/${id}/decision`, {
      cookie,
      body: { intentId: id, decision: "approved", ...shownNow(s.db, id) },
    })
    expect(intentState(id)).toBe("approved")
    const transport = vi.fn(() =>
      Promise.resolve({ upstreamRef: null, result: null })
    )
    const executed = await createExecutor(s.db, [], transport).execute(id)
    // Confirming a field is a note for core: nothing in the gate can carry it out.
    expect(executed).toEqual({ ok: false, code: "connector_unavailable" })
    expect(transport).not.toHaveBeenCalled()
    expect(intentState(id)).toBe("approved")
  })

  describe("a tap (POST /intents/:id/tap)", () => {
    const TAPPED = Object.entries(KIND_ACCESS)
      .filter(([, access]) => access.confirm === "tap")
      .map(([kind]) => kind)

    /** A waiting step of any kind, also of one no connector here could run. */
    function waiting(
      kind: Intent["kind"],
      extra: Partial<ProposeInput> = {}
    ): string {
      const stored = propose(s.db, s.policy, {
        intent: sample("things.add_todo", { title: `For ${kind}` }),
        origin: "reactive",
        waits: true,
        ...extra,
      })
      if (!stored.ok || stored.state !== "pending") throw new Error("no step")
      const intent = sample(kind)
      s.db
        .prepare(
          "UPDATE intents SET kind = ?, payload_json = ?, payload_hash = ? WHERE id = ?"
        )
        .run(kind, canonicalize(intent), payloadHash(intent), stored.intentId)
      return stored.intentId
    }
    const tap = (id: string, options: Options = {}) =>
      call("POST", `/intents/${id}/tap`, {
        cookie,
        body: shownNow(s.db, id),
        ...options,
      })

    /** The items of a tap on several, each with the hash the list gives for it. */
    const items = (ids: string[]) =>
      ids.map((intentId) => ({ intentId, ...shownNow(s.db, intentId) }))
    const tapAll = (ids: string[], options: Options = {}) =>
      call("POST", "/intents/tap", {
        cookie,
        body: { items: items(ids) },
        ...options,
      })
    const refusedFor = (reply: Reply) => {
      const checked = validateGateApiError(reply.body)
      if (!checked.ok) throw new Error(checked.errors.join("; "))
      return checked.value
    }

    /** What the owner's list says of one step. */
    const listedOne = async (id: string) => {
      const listed = validateGatePendingIntentList(
        (await call("GET", "/approvals", { cookie })).body
      )
      if (!listed.ok) throw new Error(listed.errors.join("; "))
      return listed.value.intents.find((intent) => intent.id === id)
    }

    describe("once the owner's session has edited it", () => {
      beforeEach(() => {
        // Every step of eido's own waits, as it does for an owner who wants to be asked.
        signedAccess(s.db, {
          lines: ACCESS_AREAS.map((area) => ({
            party: "eido",
            thing: `area:${area}`,
            act: 1,
          })),
        })
      })

      /** Edits a waiting step the way the app does, and gives the id of the new one. */
      const edited = async (
        id: string,
        kind: Intent["kind"],
        args: Readonly<Record<string, unknown>>
      ) => {
        const reply = await call("POST", `/approvals/${id}/edit`, {
          cookie,
          body: { intent: sample(kind, args) },
        })
        const checked = validateGatePrepareApproval(reply.body)
        if (!checked.ok) throw new Error(checked.errors.join("; "))
        return checked.value
      }

      it.each([
        ["email.archive", { messageIds: ["other"] }],
        ["email.label", { messageIds: ["other"] }],
        ["email.markRead", { messageIds: ["other"] }],
        ["confirm.field", { field: "amount" }],
      ] as const)(
        "invariant: %s takes the passkey, whichever way a tap comes and at the moment it runs",
        async (kind, args) => {
          const first = waiting(kind)
          expect(await listedOne(first)).toMatchObject({ confirm: "tap" })
          const { intentId, confirm } = await edited(first, kind, args)
          expect(confirm).toBe("passkey")
          expect(await listedOne(intentId)).toMatchObject({
            confirm: "passkey",
            editedFrom: first,
          })
          expect((await tap(intentId)).status).toBe(403)
          expect(refusedFor(await tapAll([intentId]))).toMatchObject({
            reason: "ineligible",
          })
          expect(intentState(intentId)).toBe("pending")
          // Even with a tap on record, the executor does not take it for the owner's yes.
          s.db
            .prepare(
              "INSERT INTO tap_approvals (intent_id, payload_hash, decided_at) SELECT id, payload_hash, 'now' FROM intents WHERE id = ?"
            )
            .run(intentId)
          const stored = s.db
            .prepare("SELECT payload_hash FROM intents WHERE id = ?")
            .get(intentId)
          const step = {
            id: intentId,
            hash: String(stored?.["payload_hash"]),
            tier: "approval",
            injectionJson: null,
          }
          for (const own of [kind, "file.create", "file.move"] as const)
            expect(ownerApproved(s.db, step, own), own).toBe(false)
        }
      )

      it("a to-do and a draft still take a tap: only the owner sees them", async () => {
        for (const [kind, args] of [
          ["things.add_todo", { title: "Another" }],
          ["email.draft", { subject: "Another" }],
        ] as const) {
          const { intentId, confirm } = await edited(waiting(kind), kind, args)
          expect(confirm).toBe("tap")
          expect((await tap(intentId)).status).toBe(200)
        }
      })
    })

    describe("on several at once (POST /intents/tap)", () => {
      it("approves them all and runs them one after another, in the order sent", async () => {
        const first = waiting("things.add_todo")
        const last = waiting("things.cancel_todo")
        const ran: string[] = []
        const reply = await tapAll([last, first], {
          execute: (id) => {
            ran.push(id)
            return Promise.resolve(
              id === last
                ? { ok: false, code: "invalid_state" }
                : { ok: true, upstreamRef: null, result: null }
            )
          },
        })
        expect(validateGateBatchDecisionResult(reply.body)).toEqual({
          ok: true,
          value: {
            state: "approved",
            nudge: false,
            items: [
              { intentId: last, execution: "refused" },
              { intentId: first, execution: "executed" },
            ],
          },
        })
        expect(ran).toEqual([last, first])
        expect(
          s.db.prepare("SELECT COUNT(*) AS n FROM tap_approvals").get()
        ).toEqual({ n: 2 })
        expect(
          auditRows(s.db).filter((row) => row.action === "approval.batch")
        ).toMatchObject([{ actor: "approver", target: "tap:2" }])
      })

      it.each<[string, () => string]>([
        [
          "one whose material tried to give eido orders",
          () =>
            waiting("things.cancel_todo", {
              injection: { reasons: ["fence-tag"] },
            }),
        ],
        [
          "the owner's own answer about a field",
          () => waiting("confirm.field"),
        ],
      ])("invariant: takes %s only by itself", async (_, make) => {
        const plain = waiting("things.add_todo")
        const alone = make()
        expect(await listedOne(alone)).toMatchObject({
          confirm: "tap",
          alone: true,
        })
        expect(await listedOne(plain)).not.toHaveProperty("alone")
        expect(refusedFor(await tapAll([plain, alone]))).toMatchObject({
          reason: "ineligible",
          intentId: alone,
        })
        expect([intentState(plain), intentState(alone)]).toEqual([
          "pending",
          "pending",
        ])
        expect((await tapAll([alone])).status).toBe(200)
        expect(intentState(alone)).toBe("approved")
      })

      it("takes its hashes from the list the owner was shown", async () => {
        const id = waiting("things.add_todo")
        const listed = validateGatePendingIntentList(
          (await call("GET", "/approvals", { cookie })).body
        )
        if (!listed.ok) throw new Error(listed.errors.join("; "))
        const payloadHash = listed.value.intents.find(
          (intent) => intent.id === id
        )?.payloadHash
        const reply = await call("POST", "/intents/tap", {
          cookie,
          body: { items: [{ intentId: id, payloadHash }] },
        })
        expect(reply.status).toBe(200)
      })

      it.each<[string, (id: string) => Promise<Reply>, string]>([
        ["one named twice", (id) => tapAll([id, id]), "duplicate"],
        [
          "one that takes the passkey",
          (id) => tapAll([id, waiting("email.send")]),
          "ineligible",
        ],
        [
          "one decided already",
          async (id) => {
            const other = waiting("things.cancel_todo")
            await tap(other)
            return tapAll([id, other])
          },
          "not_pending",
        ],
        [
          "one whose words are not the ones that were shown",
          (id) =>
            call("POST", "/intents/tap", {
              cookie,
              body: {
                items: [
                  ...items([id]),
                  {
                    intentId: waiting("things.cancel_todo"),
                    payloadHash: "a".repeat(64),
                  },
                ],
              },
            }),
          "changed",
        ],
      ])("invariant: approves none where there is %s", async (_, send, why) => {
        const id = waiting("things.add_todo")
        const refusal = refusedFor(await send(id))
        expect(refusal).toMatchObject({ code: "batch_refused", reason: why })
        expect(intentState(id)).toBe("pending")
        expect(
          s.db
            .prepare("SELECT 1 FROM tap_approvals WHERE intent_id = ?")
            .get(id)
        ).toBeUndefined()
      })

      it("ends one whose stored words were altered, and approves none", async () => {
        const id = waiting("things.add_todo")
        const altered = waiting("things.cancel_todo")
        s.db
          .prepare(
            "UPDATE intents SET payload_json = replace(payload_json, '\"id\"', '\"id\" ') WHERE id = ?"
          )
          .run(altered)
        expect(refusedFor(await tapAll([id, altered]))).toMatchObject({
          reason: "changed",
          intentId: altered,
        })
        expect([intentState(id), intentState(altered)]).toEqual([
          "pending",
          "rejected",
        ])
      })

      it("lets go of one the owner has closed since, and approves none", async () => {
        signedAccess(s.db, { dial: 1 })
        const own = waiting("things.add_todo")
        const closed = waiting("things.add_todo", { party: "claude" })
        signedAccess(s.db, {})
        expect(refusedFor(await tapAll([own, closed]))).toMatchObject({
          reason: "not_pending",
          intentId: closed,
        })
        expect([intentState(own), intentState(closed)]).toEqual([
          "pending",
          "rejected",
        ])
      })

      it("needs a session and a list it can read, and does not know a step that is not there", async () => {
        const id = waiting("things.add_todo")
        expect((await tapAll([id], { cookie: undefined })).status).toBe(401)
        for (const body of [{}, { items: [] }, { items: [{ intentId: id }] }])
          expect((await tapAll([], { body })).status).toBe(400)
        expect((await tapAll([id, "nothing"])).status).toBe(404)
        expect(intentState(id)).toBe("pending")
      })
    })

    it("approves a step that only the owner sees, runs it, and logs who said yes", async () => {
      const id = waiting("things.add_todo")
      const execute = vi.fn(() =>
        Promise.resolve({ ok: true as const, upstreamRef: "x", result: null })
      )
      const reply = await tap(id, { execute })
      expect(reply.status).toBe(200)
      expect(reply.body).toMatchObject({
        intentId: id,
        state: "approved",
        nudge: false,
      })
      expect(execute).toHaveBeenCalledWith(id)
      expect(
        auditRows(s.db)
          .filter((row) => row.target === id)
          .at(-1)
      ).toMatchObject({ actor: "approver", action: "intent.transition" })
      expect(s.db.prepare("SELECT intent_id FROM tap_approvals").all()).toEqual(
        [{ intent_id: id }]
      )
      expect([(await tap(id)).status, code(await tap(id))]).toEqual([
        409,
        "already_decided",
      ])
      expect(execute).toHaveBeenCalledTimes(1)
    })

    it("needs a session, the payload that was shown and nothing else, and a step that is there", async () => {
      const id = waiting("things.add_todo")
      expect((await tap(id, { cookie: undefined })).status).toBe(401)
      const shown = shownNow(s.db, id)
      for (const body of [
        [],
        {},
        { payloadHash: "A".repeat(64) },
        { ...shown, confirm: "tap" },
        null,
      ])
        expect((await tap(id, { body })).status).toBe(400)
      expect((await tap("nothing")).status).toBe(404)
      expect((await tap("x".repeat(65))).status).toBe(400)
      expect(intentState(id)).toBe("pending")
    })

    it("invariant: a tap never approves a kind that tells others or cannot be undone, at any dial and under any line", async () => {
      const ways = [
        (id: string) => tap(id),
        (id: string) =>
          call("POST", `/approvals/${id}/decision`, {
            cookie,
            body: { intentId: id, decision: "approved", ...shownNow(s.db, id) },
          }),
        (id: string) => tapAll([id]),
      ]
      const kinds = (Object.keys(KIND_ACCESS) as Intent["kind"][]).filter(
        (kind) => !TAPPED.includes(kind)
      )
      const turned = new Set<Intent["kind"]>()
      for (const [turn, act] of ([undefined, 1, 2] as const).entries())
        for (let dial = 0; dial < ACCESS_DIAL.length; dial++) {
          signedAccess(s.db, {
            dial,
            lines:
              act === undefined
                ? []
                : ["eido", "claude"].flatMap((party) =>
                    ACCESS_AREAS.map((area) => ({
                      party,
                      thing: `area:${area}`,
                      act,
                    }))
                  ),
          })
          // Each kind under half of the settings, every dial and every line among them, and each
          // time in the next of the three ways.
          for (const [index, kind] of kinds.entries()) {
            if ((index + dial + turn) % 2 !== 0) continue
            const id = waiting(kind)
            const way = ((index + dial + turn) / 2) % ways.length
            const reply = await ways[way]?.(id)
            expect([reply?.status, reply && code(reply)], kind).toEqual(
              way === 2 ? [409, "batch_refused"] : [403, "verification_failed"]
            )
            expect(intentState(id), kind).toBe("pending")
            if (turned.has(kind)) continue
            // Turning one down never needs more than a tap.
            turned.add(kind)
            await call("POST", `/approvals/${id}/decision`, {
              cookie,
              body: { intentId: id, decision: "rejected" },
            })
            expect(intentState(id), kind).toBe("rejected")
          }
        }
      expect(s.db.prepare("SELECT 1 FROM tap_approvals").get()).toBeUndefined()
    }, 20_000)

    it("invariant: a tap never approves flagged material, but for a change to the owner's own to-dos", async () => {
      for (const kind of Object.keys(KIND_ACCESS) as Intent["kind"][]) {
        const id = waiting(kind, { injection: { reasons: ["fence-tag"] } })
        const { area, confirm } = KIND_ACCESS[kind]
        const enough = area === "todos" && confirm === "tap"
        expect((await tap(id)).status, kind).toBe(enough ? 200 : 403)
        expect(intentState(id), kind).toBe(enough ? "approved" : "pending")
      }
    })

    it("is enough for each kind the table says it is", async () => {
      for (const kind of TAPPED as Intent["kind"][])
        expect((await tap(waiting(kind))).status, kind).toBe(200)
      expect(TAPPED).toContain("things.update_todo")
    })

    it("lets go of a step whose area the owner has closed since", async () => {
      signedAccess(s.db, { dial: 1 })
      const id = waiting("things.add_todo", { party: "claude" })
      signedAccess(s.db, {})
      const reply = await tap(id)
      expect([reply.status, code(reply)]).toEqual([403, "forbidden"])
      expect(intentState(id)).toBe("rejected")
    })

    it("says who asked for a step, and that the note on another party's is its own", async () => {
      signedAccess(s.db, { dial: 1 })
      for (const party of ["eido", "claude"]) {
        const id = waiting("email.send", { party, rationale: "Lorem ipsum." })
        const reply = await call("POST", `/approvals/${id}/nonce`, {
          cookie,
          body: {},
        })
        const parsed = validateGatePrepareApproval(reply.body)
        if (!parsed.ok) throw new Error(parsed.errors.join("; "))
        expect(parsed.value.party).toBe(party)
        expect(parsed.value.rationaleFrom).toBe(
          party === "eido" ? undefined : "gate"
        )
      }
    })

    /** Other words under the same id, and the hash to match, after `id` was shown. */
    const alter = (id: string, other: Intent) =>
      s.db
        .prepare(
          "UPDATE intents SET payload_json = ?, payload_hash = ? WHERE id = ?"
        )
        .run(canonicalize(other), payloadHash(other), id)

    it.each<
      [string, Intent["kind"], (id: string, hash: string) => Promise<Reply>]
    >([
      [
        "a tap on one",
        "things.add_todo",
        (id, hash) => tap(id, { body: { payloadHash: hash } }),
      ],
      [
        "a tap on several",
        "things.add_todo",
        (id, hash) =>
          tapAll([], {
            body: { items: [{ intentId: id, payloadHash: hash }] },
          }),
      ],
      [
        "an answer about a field",
        "confirm.field",
        (id, hash) =>
          call("POST", `/approvals/${id}/decision`, {
            cookie,
            body: { intentId: id, decision: "approved", payloadHash: hash },
          }),
      ],
    ])(
      "invariant: %s says yes only to what was on screen",
      async (_, kind, send) => {
        const id = waiting(kind)
        const shown = shownNow(s.db, id).payloadHash
        const was = String(
          s.db
            .prepare("SELECT payload_json AS p FROM intents WHERE id = ?")
            .get(id)?.["p"]
        )
        const other = sample(
          kind,
          kind === "confirm.field" ? { confidence: 0.1 } : { title: "Other" }
        )
        expect(canonicalize(other)).not.toBe(was)
        alter(id, other)
        const reply = await send(id, shown)
        expect(reply.status).toBe(409)
        expect(refusedFor(reply)).toMatchObject({
          code: "batch_refused",
          reason: "changed",
          intentId: id,
        })
        expect(intentState(id)).toBe("pending")
        expect(auditRows(s.db).at(-1)).toMatchObject({
          action: "approval.refused.changed",
          target: id,
        })
        expect(
          s.db.prepare("SELECT 1 FROM approved_payloads").get()
        ).toBeUndefined()
        // Shown as it is now, it can be answered.
        expect((await send(id, shownNow(s.db, id).payloadHash)).status).toBe(
          200
        )
      }
    )

    it("refuses a step whose stored words are not the ones that were proposed", async () => {
      const id = waiting("things.add_todo")
      s.db
        .prepare(
          "UPDATE intents SET payload_json = replace(payload_json, '\"title\"', '\"title\" ') WHERE id = ?"
        )
        .run(id)
      const reply = await tap(id)
      expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
      expect(intentState(id)).toBe("rejected")
      expect(auditRows(s.db).at(-1)?.action).toBe("alert.approval_mismatch")
    })
  })

  it("refuses approval of external intent without assertion", async () => {
    const id = pendingSend()
    const reply = await call("POST", `/approvals/${id}/decision`, {
      cookie,
      body: {
        intentId: id,
        decision: "approved",
        ...shownNow(s.db, id),
      },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(intentState(id)).toBe("pending")
  })

  it("refuses an approval signed over another intent's challenge", async () => {
    const id = pendingSend()
    const prepared = await prepare(id)
    const reply = await call("POST", `/approvals/${id}/decision`, {
      cookie,
      body: {
        intentId: id,
        decision: "approved",
        nonce: prepared.nonce,
        assertion: assertion(
          auth,
          deviceChallenge(prepared.payloadHash, "other-intent", prepared.nonce)
        ),
      },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(intentState(id)).toBe("rejected")
  })

  it("refuses a decision whose intentId is not the one in the path", async () => {
    const id = pendingSend()
    const reply = await call("POST", `/approvals/${id}/decision`, {
      cookie,
      body: { intentId: "another", decision: "rejected" },
    })
    expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
    expect(intentState(id)).toBe("pending")
  })

  it("rejects with a reason code and records it", async () => {
    const id = pendingSend()
    const reply = await call("POST", `/approvals/${id}/decision`, {
      cookie,
      body: { intentId: id, decision: "rejected", reasonCode: "wrong_tone" },
    })
    expect(reply.body).toEqual({ intentId: id, state: "rejected" })
    expect(
      s.db
        .prepare("SELECT reason_code FROM approvals WHERE intent_id = ?")
        .get(id)
    ).toEqual({ reason_code: "wrong_tone" })
  })

  it("refuses a reason code outside the decided list", async () => {
    const id = pendingSend()
    const reply = await call("POST", `/approvals/${id}/decision`, {
      cookie,
      body: { intentId: id, decision: "rejected", reasonCode: "not_now" },
    })
    expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
    expect(intentState(id)).toBe("pending")
  })

  it("404s a reject of an unknown intent and 409s a second reject", async () => {
    const unknown = await call("POST", "/approvals/nope/decision", {
      cookie,
      body: { intentId: "nope", decision: "rejected" },
    })
    expect([unknown.status, code(unknown)]).toEqual([404, "not_found"])
    const id = pendingSend()
    const reject = { cookie, body: { intentId: id, decision: "rejected" } }
    await call("POST", `/approvals/${id}/decision`, reject)
    const again = await call("POST", `/approvals/${id}/decision`, reject)
    expect([again.status, code(again)]).toEqual([409, "already_decided"])
  })

  it.each([
    ["not JSON", { ok: true, text: "[" } as const, 400],
    ["over 1 MiB", { ok: false } as const, 413],
  ])("refuses a decision body that is %s", async (_name, raw, status) => {
    const reply = await call("POST", "/approvals/x/decision", { cookie, raw })
    expect(reply.status).toBe(status)
  })

  it("returns the history of an intent, and 404 for an unknown one", async () => {
    const id = pendingSend()
    const reply = await call("GET", `/approvals/${id}/history`, { cookie })
    const parsed = validateGateIntentHistory(reply.body)
    if (!parsed.ok) throw new Error(parsed.errors.join("; "))
    expect(parsed.value.entries.map((entry) => entry.to)).toEqual([
      "proposed",
      "pending",
    ])
    const unknown = await call("GET", "/approvals/nope/history", { cookie })
    expect(unknown.status).toBe(404)
  })

  describe("GET /executions/not-run (#989)", () => {
    const HASH = "0".repeat(64)

    /** What the owner's approval leaves in the log, which a row is named by. */
    const approve = (id: string) => {
      if (intentState(id) === "pending")
        transition(s.db, id, "approved", "approver")
    }

    function approvedIntent(): string {
      const id = pendingSend()
      approve(id)
      return id
    }

    /** One executor audit row for the intent, as the executor writes it. */
    function attempt(id: string, action: GateAuditAction): void {
      append(s.db, { actor: "executor", action, target: id, detailHash: HASH })
    }

    function setState(id: string, to: string): void {
      s.db.prepare("UPDATE intents SET state = ? WHERE id = ?").run(to, id)
    }

    async function list(): Promise<
      { id: string; outcome: string; code: string }[]
    > {
      const reply = await call("GET", "/executions/not-run", { cookie })
      expect(reply.status).toBe(200)
      const parsed = validateGateNotRunList(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      return parsed.value.items.map(({ id, outcome, code }) => ({
        id,
        outcome,
        code,
      }))
    }

    it("lists a refusal the real executor recorded, with kind and connector", async () => {
      const id = approvedIntent()
      const transport = vi.fn(() =>
        Promise.resolve({ upstreamRef: null, result: null })
      )
      expect(await createExecutor(s.db, [], transport).execute(id)).toEqual({
        ok: false,
        code: "missing_approval",
      })
      const reply = await call("GET", "/executions/not-run", { cookie })
      const parsed = validateGateNotRunList(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      const first = parsed.value.items[0]
      expect(first).toMatchObject({
        id,
        kind: "email.send",
        connector: "mail",
        outcome: "refused",
        code: "missing_approval",
      })
      expect(parsed.value.items).toHaveLength(1)
      expect(Number.isNaN(Date.parse(first?.at ?? ""))).toBe(false)
      expect(transport).not.toHaveBeenCalled()
    })

    it("names the owner's own to-dos, and a mail by who it goes to, never its subject", async () => {
      const failed = (intent: Intent) => {
        const result = propose(s.db, s.policy, { intent, origin: "proactive" })
        if (!result.ok) throw new Error("not proposed")
        approve(result.intentId)
        attempt(result.intentId, "execute.failed.upstream_error")
        setState(result.intentId, "failed")
        return result.intentId
      }
      const complete = failed(sample("things.complete_todo", { id: "todo-7" }))
      const rename = failed(
        sample("things.update_todo", { id: "todo-8", title: "Buy blue paint" })
      )
      const mail = pendingSend({ subject: "Not in the list" })
      approve(mail)
      attempt(mail, "execute.failed.upstream_error")
      setState(mail, "failed")
      const reply = await call("GET", "/executions/not-run", { cookie })
      const parsed = validateGateNotRunList(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      expect(
        Object.fromEntries(
          parsed.value.items.map(({ id, title, thingsTodoId }) => [
            id,
            { title, thingsTodoId },
          ])
        )
      ).toEqual({
        [complete]: { title: undefined, thingsTodoId: "todo-7" },
        [rename]: { title: "Buy blue paint", thingsTodoId: "todo-8" },
        [mail]: {
          title: "Email to someone@example.com",
          thingsTodoId: undefined,
        },
      })
      expect(JSON.stringify(reply.body)).not.toContain("Not in the list")
    })

    it("says who asked for each, also for one the owner edited", async () => {
      signedAccess(s.db, { dial: 2 })
      const failed = (party: string): string => {
        const proposed = propose(s.db, s.policy, {
          intent: sample("email.send"),
          origin: "reactive",
          waits: true,
          party,
        })
        if (!proposed.ok) throw new Error("not proposed")
        const edited = editIntent(
          s.db,
          s.policy,
          proposed.intentId,
          sample("email.send", { subject: "Edited" }),
          "approver"
        )
        if (!edited.ok) throw new Error(edited.code)
        attempt(edited.intentId, "execute.failed.upstream_error")
        setState(edited.intentId, "failed")
        return edited.intentId
      }
      const [own, asked] = [failed("eido"), failed("claude")]
      const reply = await call("GET", "/executions/not-run", { cookie })
      const parsed = validateGateNotRunList(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      expect(
        Object.fromEntries(
          parsed.value.items.map(({ id, party }) => [id, party])
        )
      ).toEqual({ [own]: "eido", [asked]: "claude" })
    })

    it("lists a failure when the executor moved the intent to failed", async () => {
      const id = approvedIntent()
      attempt(id, "execute.failed.upstream_error")
      setState(id, "failed")
      expect(await list()).toEqual([
        { id, outcome: "failed", code: "upstream_error" },
      ])
    })

    it("lists an unknown outcome and keeps the intent approved", async () => {
      const id = approvedIntent()
      attempt(id, "execute.outcome_unknown")
      expect(await list()).toEqual([
        { id, outcome: "unknown", code: "outcome_unknown" },
      ])
    })

    it.each([
      ["execute.refused.outcome_unresolved", "approved", "unknown"],
      ["execute.failed.changed_during_execution", "failed", "unknown"],
      ["execute.refused.session_unavailable", "approved", "refused"],
      ["alert.hash_mismatch", "failed", "failed"],
    ] as const)(
      "reads %s on a %s intent as %s, the rule the decision reply uses",
      async (action, intentState, outcome) => {
        const id = approvedIntent()
        attempt(id, action)
        setState(id, intentState)
        expect((await list()).map((item) => item.outcome)).toEqual([outcome])
      }
    )

    it("leaves out an intent that later executed", async () => {
      const id = approvedIntent()
      attempt(id, "execute.refused.session_unavailable")
      expect(await list()).toHaveLength(1)
      attempt(id, "execute")
      setState(id, "executed")
      expect(await list()).toEqual([])
    })

    it("reads the latest attempt, not an earlier one", async () => {
      const id = approvedIntent()
      attempt(id, "execute.refused.session_unavailable")
      attempt(id, "execute.refused.connector_unavailable")
      expect(await list()).toEqual([
        { id, outcome: "refused", code: "connector_unavailable" },
      ])
    })

    it("leaves out an approved intent that was never attempted and an undo attempt", async () => {
      const waiting = approvedIntent()
      const undone = approvedIntent()
      attempt(undone, "undo.refused.undo_not_allowed")
      expect(await list()).toEqual([])
      expect(intentState(waiting)).toBe("approved")
    })

    it("does not list a latest attempt that succeeded, whatever the stored state says", async () => {
      const id = approvedIntent()
      attempt(id, "execute.refused.session_unavailable")
      attempt(id, "execute")
      expect(await list()).toEqual([])
    })

    it("still lists a row whose stored payload no longer parses, without a connector", async () => {
      const id = approvedIntent()
      attempt(id, "execute.failed.hash_mismatch")
      s.db
        .prepare("UPDATE intents SET payload_json = ? WHERE id = ?")
        .run("not json", id)
      const reply = await call("GET", "/executions/not-run", { cookie })
      const parsed = validateGateNotRunList(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      expect(parsed.value.items).toHaveLength(1)
      expect(parsed.value.items[0]).toMatchObject({ id, code: "hash_mismatch" })
      expect(parsed.value.items[0]).not.toHaveProperty("connector")
    })

    it("leaves out intents that are pending or rejected", async () => {
      const pending = pendingSend()
      attempt(pending, "execute.refused.invalid_state")
      const rejected = pendingSend()
      attempt(rejected, "execute.refused.invalid_state")
      setState(rejected, "rejected")
      expect(await list()).toEqual([])
    })

    it("lists newest attempt first, one row per intent", async () => {
      const first = approvedIntent()
      const second = approvedIntent()
      attempt(first, "execute.refused.session_unavailable")
      attempt(second, "execute.refused.session_unavailable")
      attempt(first, "execute.refused.connector_unavailable")
      expect((await list()).map((item) => item.id)).toEqual([first, second])
    })

    it("lists a write the gate stopped in the middle of, once it is no longer running", async () => {
      const id = approvedIntent()
      // What the executor records with its claim, before it sends.
      attempt(id, "execute.started")
      expect(await list()).toEqual([
        { id, outcome: "unknown", code: "outcome_unresolved" },
      ])
    })

    describe("writes that ran without asking", () => {
      function unaskedIntent(): string {
        const result = propose(s.db, s.policy, {
          intent: sample("email.label"),
          origin: "reactive",
        })
        if (!result.ok || result.tier !== "auto") throw new Error("not auto")
        return result.intentId
      }

      function attemptedAt(
        id: string,
        action: GateAuditAction,
        ts: string
      ): void {
        append(s.db, {
          actor: "executor",
          action,
          target: id,
          detailHash: HASH,
          ts,
        })
      }

      it("lists the last week's, refused and failed, and not older ones", async () => {
        const day = 24 * 60 * 60 * 1000
        const ago = (days: number) =>
          new Date(START.getTime() - days * day).toISOString()
        const old = unaskedIntent()
        attemptedAt(old, "execute.refused.connector_unavailable", ago(7.1))
        const failed = unaskedIntent()
        attemptedAt(failed, "execute.failed.upstream_error", ago(6.9))
        setState(failed, "failed")
        const refused = unaskedIntent()
        attemptedAt(refused, "execute.refused.connector_unavailable", ago(1))
        expect(await list()).toEqual([
          { id: refused, outcome: "refused", code: "connector_unavailable" },
          { id: failed, outcome: "failed", code: "upstream_error" },
        ])
      })

      it("keeps an approved one listed however old it is", async () => {
        const id = approvedIntent()
        attemptedAt(
          id,
          "execute.refused.connector_unavailable",
          "2020-01-01T00:00:00.000Z"
        )
        expect((await list()).map((item) => item.id)).toEqual([id])
      })

      it("runs again on Retry", async () => {
        const id = unaskedIntent()
        attemptedAt(
          id,
          "execute.refused.connector_unavailable",
          START.toISOString()
        )
        const reply = await call("POST", `/executions/${id}/retry`, {
          cookie,
          body: {},
          execute: () =>
            Promise.resolve({ ok: true, upstreamRef: null, result: null }),
        })
        expect(reply.body).toEqual({ id, execution: "executed" })
      })

      describe("Retry after the owner changed what may run without asking", () => {
        const retried = async (id: string) => {
          const execute = vi.fn(() =>
            Promise.resolve({
              ok: true,
              upstreamRef: null,
              result: null,
            } as const)
          )
          const reply = await call("POST", `/executions/${id}/retry`, {
            cookie,
            body: {},
            execute,
          })
          return { reply, ran: execute.mock.calls.length }
        }
        const rules = (party: string, thing: string, act: 0 | 1 | 2) =>
          signedAccess(s.db, { lines: [{ party, thing, act }] })

        it("refuses a kind that now asks first, and runs it once it is automatic again", async () => {
          const id = unaskedIntent()
          rules("eido", "area:email", 1)
          const { reply, ran } = await retried(id)
          expect([reply.status, code(reply)]).toEqual([409, "tier_changed"])
          expect(ran).toBe(0)
          expect(intentState(id)).toBe("approved")
          rules("eido", "area:email", 2)
          expect((await retried(id)).reply.body).toEqual({
            id,
            execution: "executed",
          })
        })

        it("answers refused, and runs nothing, while its connector is switched off", async () => {
          const id = unaskedIntent()
          s.db.exec("UPDATE connectors SET enabled = 0")
          const { reply, ran } = await retried(id)
          expect(reply.body).toEqual({ id, execution: "refused" })
          expect(ran).toBe(0)
        })

        it("refuses one whose stored payload no longer checks out", async () => {
          const id = unaskedIntent()
          for (const payload of ["not json", "{}"]) {
            s.db
              .prepare("UPDATE intents SET payload_json = ? WHERE id = ?")
              .run(payload, id)
            const { reply, ran } = await retried(id)
            expect([reply.status, code(reply), ran]).toEqual([
              409,
              "tier_changed",
              0,
            ])
          }
        })

        it.each([
          "things.add_todo",
          "things.schedule_todo",
          "things.complete_todo",
          "things.update_todo",
          "things.cancel_todo",
          "things.add_project",
        ] as const)(
          "runs an assistant's %s again only while the rules still let it run",
          async (kind) => {
            const things = validateConnectorManifest(
              structuredClone(REVIEWED_MANIFESTS["things"])
            )
            if (!things.ok) throw new Error(things.errors.join("; "))
            signedPin(s.db, { ...things.value, version: 100 })
            rules("claude", "area:todos", 2)
            const result = propose(s.db, s.policy, {
              intent: sample(kind),
              origin: "reactive",
              party: "claude",
            })
            if (!result.ok || result.tier !== "auto")
              throw new Error("not auto")
            const id = result.intentId

            for (const act of [1, 0] as const) {
              rules("claude", "area:todos", act)
              const { reply, ran } = await retried(id)
              expect([reply.status, code(reply), ran]).toEqual([
                409,
                "tier_changed",
                0,
              ])
            }
            rules("claude", "area:todos", 2)
            expect((await retried(id)).reply.body).toEqual({
              id,
              execution: "executed",
            })
          }
        )
      })

      it("reports one that did not run, passes the answer on, and lists none while it runs", async () => {
        const notify = vi.fn(() => Promise.reject(new Error("push is down")))
        const answers: (() => Promise<ExecutionResult>)[] = [
          () => Promise.resolve({ ok: true, upstreamRef: null, result: null }),
          () => Promise.resolve({ ok: false, code: "session_unavailable" }),
          () => Promise.resolve({ ok: false, code: "outcome_unknown" }),
          () => Promise.reject(new Error("synthetic crash")),
        ]
        const listed: unknown[] = []
        const run = executeUnasked(
          s.db,
          async (id) => {
            attempt(id, "execute.started")
            listed.push(await list())
            const next = answers.shift()
            if (next === undefined) throw new Error("no answer left")
            return next()
          },
          notify,
          (id) => {
            made.push(id)
            throw new Error("the alert could not be made")
          }
        )
        const made: string[] = []
        const first = unaskedIntent()
        expect(await run(first)).toMatchObject({ ok: true })
        expect(notify).not.toHaveBeenCalled()
        expect(made).toEqual([first])
        const second = await run(unaskedIntent())
        expect(second).toEqual({ ok: false, code: "session_unavailable" })
        await run(unaskedIntent())
        await expect(run(unaskedIntent())).rejects.toThrow("synthetic crash")
        expect(notify.mock.calls).toEqual([
          ["refused"],
          ["unknown"],
          ["unknown"],
        ])
        expect(listed[0]).toEqual([])
        expect(made).toEqual([first])
      })
    })

    it("does not depend on audit paging: an old refusal is listed after the audit page moved on", async () => {
      const id = approvedIntent()
      attempt(id, "execute.refused.session_unavailable")
      for (let i = 0; i < 60; i++) {
        append(s.db, {
          actor: "system",
          action: "push.unavailable",
          target: `n-${i}`,
          detailHash: HASH,
        })
      }
      const page = await call("GET", "/audit", { cookie })
      expect(JSON.stringify(page.body)).not.toContain(id)
      expect(await list()).toEqual([
        { id, outcome: "refused", code: "session_unavailable" },
      ])
    })

    it("names the connector the payload pins, and the only binding when it names none", async () => {
      const lone = approvedIntent()
      attempt(lone, "execute.refused.connector_unavailable")
      const things = propose(s.db, s.policy, {
        intent: sample("things.update_todo"),
        origin: "reactive",
      })
      if (!things.ok) throw new Error("not proposed")
      approve(things.intentId)
      attempt(things.intentId, "execute.refused.connector_unavailable")
      signedPin(s.db, manifest("gmail", MAIL_OPS))
      const pinned = propose(s.db, s.policy, {
        intent: { ...sample("email.send"), connector: "gmail" },
        origin: "reactive",
      })
      if (!pinned.ok) throw new Error("not proposed")
      approve(pinned.intentId)
      attempt(pinned.intentId, "execute.refused.connector_unavailable")
      const reply = await call("GET", "/executions/not-run", { cookie })
      const parsed = validateGateNotRunList(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      expect(
        parsed.value.items.map(({ id, kind, connector }) => ({
          id,
          kind,
          connector,
        }))
      ).toEqual([
        { id: pinned.intentId, kind: "email.send", connector: "gmail" },
        {
          id: things.intentId,
          kind: "things.update_todo",
          connector: "things",
        },
        { id: lone, kind: "email.send", connector: "mail" },
      ])
    })

    it("leaves the connector out when two connectors bind the kind and the payload names none", async () => {
      const things = propose(s.db, s.policy, {
        intent: sample("things.update_todo"),
        origin: "reactive",
      })
      if (!things.ok) throw new Error("not proposed")
      approve(things.intentId)
      attempt(things.intentId, "execute.refused.connector_unavailable")
      signedPin(s.db, manifest("things-two", THINGS_OPS))
      const reply = await call("GET", "/executions/not-run", { cookie })
      const parsed = validateGateNotRunList(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      expect(parsed.value.items).toHaveLength(1)
      expect(parsed.value.items[0]).toMatchObject({
        id: things.intentId,
        kind: "things.update_todo",
      })
      expect(parsed.value.items[0]).not.toHaveProperty("connector")
    })
  })

  describe("POST /executions/:id/resolve (#981)", () => {
    const HASH = "0".repeat(64)

    /** An approved write the executor sent and never heard back from. */
    function unknownWrite(): string {
      const id = pendingSend()
      s.db.prepare("UPDATE intents SET state = 'approved' WHERE id = ?").run(id)
      s.db
        .prepare(
          "INSERT INTO execution_attempts (intent_id, direction, started_at) VALUES (?, 'execute', ?)"
        )
        .run(id, START.toISOString())
      append(s.db, {
        actor: "executor",
        action: "execute.outcome_unknown",
        target: id,
        detailHash: HASH,
      })
      return id
    }

    const resolveCall = (id: string, body: unknown) =>
      call("POST", `/executions/${id}/resolve`, { cookie, body })

    async function notRunIds(): Promise<string[]> {
      const reply = await call("GET", "/executions/not-run", { cookie })
      const parsed = validateGateNotRunList(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      return parsed.value.items.map((item) => item.id)
    }

    it("answers executed and takes the write off the not-run list", async () => {
      const id = unknownWrite()
      expect(await notRunIds()).toEqual([id])
      const reply = await resolveCall(id, { happened: true })
      expect(reply.status).toBe(200)
      expect(validateGateResolveResult(reply.body)).toEqual({
        ok: true,
        value: { id, state: "executed" },
      })
      expect(intentState(id)).toBe("executed")
      expect(await notRunIds()).toEqual([])
    })

    it("answers failed and takes the write off the not-run list, since the owner settled it", async () => {
      const id = unknownWrite()
      const reply = await resolveCall(id, { happened: false })
      expect(validateGateResolveResult(reply.body)).toEqual({
        ok: true,
        value: { id, state: "failed" },
      })
      expect(intentState(id)).toBe("failed")
      expect(await notRunIds()).toEqual([])
    })

    it("keeps an executor failure on the not-run list", async () => {
      const id = pendingSend()
      s.db.prepare("UPDATE intents SET state = 'failed' WHERE id = ?").run(id)
      append(s.db, {
        actor: "executor",
        action: "execute.failed.upstream_error",
        target: id,
        detailHash: HASH,
      })
      expect(await notRunIds()).toEqual([id])
    })

    it("409s outcome_not_unknown for a second answer and leaves the first", async () => {
      const id = unknownWrite()
      await resolveCall(id, { happened: false })
      const again = await resolveCall(id, { happened: true })
      expect([again.status, code(again)]).toEqual([409, "outcome_not_unknown"])
      expect(intentState(id)).toBe("failed")
    })

    it("404s an unknown intent", async () => {
      const reply = await resolveCall("nope", { happened: true })
      expect([reply.status, code(reply)]).toEqual([404, "not_found"])
    })

    it("400s an id longer than 64 characters", async () => {
      const reply = await resolveCall("x".repeat(65), { happened: true })
      expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
    })

    it.each([
      [{}],
      [{ happened: "yes" }],
      [{ happened: true, extra: 1 }],
      [[]],
      [null],
    ])("400s a body that is not { happened: boolean } (%j)", async (body) => {
      const id = unknownWrite()
      const reply = await resolveCall(id, body)
      expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
      expect(intentState(id)).toBe("approved")
    })
  })

  describe("edit", () => {
    it("lists an edited one at the time and place it was first asked for", async () => {
      const askedAt = new Date(Date.now() - 3_600_000).toISOString()
      const original = pendingSend()
      s.db
        .prepare("UPDATE intents SET created_at = ? WHERE id = ?")
        .run(askedAt, original)
      const later = pendingSend({ subject: "Asked later" })
      let id = original
      for (const subject of ["Edited", "Edited again"]) {
        const reply = await call("POST", `/approvals/${id}/edit`, {
          cookie,
          body: { intent: sample("email.send", { subject }) },
        })
        const parsed = validateGatePrepareApproval(reply.body)
        if (!parsed.ok) throw new Error(parsed.errors.join("; "))
        id = parsed.value.intentId
      }
      const list = validateGatePendingIntentList(
        (await call("GET", "/approvals", { cookie })).body
      )
      if (!list.ok) throw new Error(list.errors.join("; "))
      expect(list.value.intents.map((one) => one.id)).toEqual([id, later])
      expect(list.value.intents[0]?.createdAt).toBe(askedAt)
    })

    it("replaces the intent and returns a prepare for the new one, which then signs", async () => {
      const original = pendingSend({ rationale: "lorem ipsum" })
      const reply = await call("POST", `/approvals/${original}/edit`, {
        cookie,
        body: { intent: sample("email.send", { subject: "Edited" }) },
      })
      expect(reply.status).toBe(200)
      const parsed = validateGatePrepareApproval(reply.body)
      if (!parsed.ok) throw new Error(parsed.errors.join("; "))
      const card = parsed.value
      expect(card.intentId).not.toBe(original)
      expect(card).toMatchObject({
        editedFrom: original,
        rationale: "lorem ipsum",
        documentIds: ["doc-1", "doc-2"],
        contextPackId: "pack-1",
      })
      expect(card.payload).toContain("Edited")
      const history = await call("GET", `/approvals/${original}/history`, {
        cookie,
      })
      expect(history.body).toMatchObject({
        entries: [{}, {}, { to: "rejected", reason: "edited" }],
      })
      const signed = await call(
        "POST",
        `/approvals/${card.intentId}/decision`,
        {
          cookie,
          body: {
            intentId: card.intentId,
            decision: "approved",
            nonce: card.nonce,
            assertion: assertion(
              auth,
              deviceChallenge(card.payloadHash, card.intentId, card.nonce)
            ),
          },
        }
      )
      expect(signed.body).toEqual({
        intentId: card.intentId,
        state: "approved",
        nudge: false,
      })
    })

    it("refuses an edit that would change the tier, keeping the original pending", async () => {
      const created = propose(s.db, s.policy, {
        intent: sample("calendar.create", { guests: ["guest@example.com"] }),
        origin: "reactive",
      })
      if (!created.ok || created.state !== "pending")
        throw new Error("not pending")
      const reply = await call("POST", `/approvals/${created.intentId}/edit`, {
        cookie,
        body: { intent: sample("calendar.create") },
      })
      expect([reply.status, code(reply)]).toEqual([409, "tier_changed"])
      expect(intentState(created.intentId)).toBe("pending")
    })

    it("refuses an edit policy forbids", async () => {
      await signedFileRoots(s.db, {
        roots: [
          {
            id: "notes",
            root: {
              path: "/synthetic/notes",
              dev: "1",
              ino: "2",
              trashDir: "trash",
            },
          },
        ],
      })
      const created = propose(s.db, s.policy, {
        intent: sample("file.delete"),
        origin: "task",
      })
      if (!created.ok || created.state !== "pending")
        throw new Error("not pending")
      const reply = await call("POST", `/approvals/${created.intentId}/edit`, {
        cookie,
        body: { intent: sample("file.delete", { root: "elsewhere" }) },
      })
      expect([reply.status, code(reply)]).toEqual([403, "forbidden"])
      expect(intentState(created.intentId)).toBe("pending")
    })

    // The edit form's Calendar, List and Folder pickers (#991) change calendarId, listId and
    // toPath. Each edit must pass at the tier the original had: the proposal is proactive, so
    // it is held for approval whatever the operation's own tier.
    describe.each([
      {
        kind: "apple.event_create",
        field: "calendarId",
        after: "cal-2",
      },
      {
        kind: "apple.reminder_create",
        field: "listId",
        after: "list-2",
      },
      {
        kind: "file.move",
        field: "toPath",
        after: "archive/2026/a.txt",
      },
    ] as const)("a $kind", ({ kind, field, after }) => {
      const pendingProactive = async () => {
        await signedFileRoots(s.db, {
          roots: [
            {
              id: "notes",
              root: {
                path: "/synthetic/notes",
                dev: "1",
                ino: "2",
                trashDir: "trash",
              },
            },
          ],
        })
        const apple = validateConnectorManifest(
          structuredClone(REVIEWED_MANIFESTS[APPLE_CONNECTOR])
        )
        if (!apple.ok) throw new Error(apple.errors.join("; "))
        signedPin(s.db, apple.value)
        const created = propose(s.db, s.policy, {
          intent: sample(kind),
          origin: "proactive",
        })
        if (!created.ok || created.state !== "pending")
          throw new Error("not pending")
        return created
      }

      it(`takes a new ${field} at the same tier and replaces the original`, async () => {
        const created = await pendingProactive()
        const reply = await call(
          "POST",
          `/approvals/${created.intentId}/edit`,
          {
            cookie,
            body: { intent: sample(kind, { [field]: after }) },
          }
        )
        expect(reply.status).toBe(200)
        const parsed = validateGatePrepareApproval(reply.body)
        if (!parsed.ok) throw new Error(parsed.errors.join("; "))
        expect(parsed.value).toMatchObject({
          kind,
          editedFrom: created.intentId,
          state: "pending",
        })
        expect(JSON.parse(parsed.value.payload)).toMatchObject({
          args: { [field]: after },
        })
        expect(intentState(created.intentId)).toBe("rejected")
        expect(
          s.db
            .prepare("SELECT tier FROM intents WHERE id = ?")
            .get(parsed.value.intentId)?.["tier"]
        ).toBe(created.tier)
      })
    })

    it.each([
      ["of another kind", { kind: "email.trash", args: { messageIds: ["m"] } }],
      ["the schemas refuse", { kind: "email.send", args: { to: [] } }],
    ])("422s an edited intent %s", async (_name, intent) => {
      const id = pendingSend()
      const reply = await call("POST", `/approvals/${id}/edit`, {
        cookie,
        body: { intent },
      })
      expect([reply.status, code(reply)]).toEqual([422, "invalid_request"])
      expect(intentState(id)).toBe("pending")
    })

    it("404s an edit of an unknown intent and 409s one already decided", async () => {
      const body = { intent: sample("email.send") }
      const unknown = await call("POST", "/approvals/nope/edit", {
        cookie,
        body,
      })
      expect(unknown.status).toBe(404)
      const id = pendingSend()
      await call("POST", `/approvals/${id}/decision`, {
        cookie,
        body: { intentId: id, decision: "rejected" },
      })
      const decided = await call("POST", `/approvals/${id}/edit`, {
        cookie,
        body,
      })
      expect([decided.status, code(decided)]).toEqual([409, "already_decided"])
    })

    it.each([
      ["not JSON", { ok: true, text: "nope" } as const, 400],
      ["not an edit", { ok: true, text: '{"intent":1}' } as const, 400],
      ["over 1 MiB", { ok: false } as const, 413],
    ])("refuses an edit body that is %s", async (_name, raw, status) => {
      const reply = await call("POST", "/approvals/x/edit", { cookie, raw })
      expect(reply.status).toBe(status)
    })
  })
})

describe("phoneHandler: passkey enrolment with a code (#202)", () => {
  const MINUTE = 60 * 1000

  function issue(): string {
    const issued = issueEnrolmentCode(s.db, "admin", () => at)
    if (!issued.ok) throw new Error("the code was not issued")
    return issued.code
  }

  async function challengeFor(enrolmentCode: string): Promise<string> {
    const reply = await call("POST", "/passkey/enroll/options", {
      body: { code: enrolmentCode },
    })
    const parsed = validateGateEnrolOptions(reply.body)
    if (!parsed.ok) throw new Error(`no options: ${String(code(reply))}`)
    return parsed.value.challenge
  }

  function credentialIds(): string[] {
    return s.db
      .prepare("SELECT credential_id FROM credentials ORDER BY credential_id")
      .all()
      .map((row) => String(row["credential_id"]))
  }

  function codeUsed(enrolmentCode: string): boolean {
    const hash = createHash("sha256")
      .update(enrolmentCode.replace(/-/g, ""))
      .digest("hex")
    const row = s.db
      .prepare("SELECT used_at FROM enrolment_codes WHERE code_hash = ?")
      .get(hash)
    return row?.["used_at"] !== null
  }

  /** The detail hash of a refused code, computed here from the spec: outcome and code hash. */
  function refusalHash(outcome: string, enrolmentCode: string): string {
    return payloadHash({
      outcome,
      code_sha256: createHash("sha256")
        .update(enrolmentCode.replace(/-/g, ""))
        .digest("hex"),
    })
  }

  function lastAudit(action: string): string | undefined {
    return auditRows(s.db)
      .filter((row) => row.action === action)
      .at(-1)?.detail_hash
  }

  it("stores one credential, consumes the code and signs the phone in", async () => {
    const enrolmentCode = issue()
    const options = await call("POST", "/passkey/enroll/options", {
      body: { code: enrolmentCode },
    })
    expect(options.status).toBe(200)
    expect(options.body).toMatchObject({
      rpId: "eido.example.invalid",
      expiresAt: "2026-10-19T08:10:00.000Z",
    })
    const challenge = await challengeFor(enrolmentCode)
    const reply = await call("POST", "/passkey/enroll", {
      body: {
        code: enrolmentCode,
        registration: registration(auth, challenge),
      },
    })
    expect(reply.status).toBe(200)
    const firstEnrolled = validateGateEnrolled(reply.body)
    if (!firstEnrolled.ok) throw new Error("the reply is not an enrolment")
    expect(firstEnrolled.value.expiresAt).toBe("2026-10-19T20:00:00.000Z")
    expect(firstEnrolled.value.recoveryKey).toMatch(
      /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/
    )
    expect(credentialIds()).toEqual([auth.credentialId])
    expect(codeUsed(enrolmentCode)).toBe(true)
    const rawCookies = reply.headers?.["set-cookie"]
    const cookies: readonly string[] =
      typeof rawCookies === "string" ? [rawCookies] : (rawCookies ?? [])
    expect(cookies).toHaveLength(2)
    expect(cookies[0]).toMatch(
      /^eido_gate_session=[A-Za-z0-9_-]{43}; Max-Age=2592000; Path=\/api\/gate; HttpOnly; Secure; SameSite=Strict$/
    )
    expect(cookies[1]).toMatch(
      /^eido_web_session=[A-Za-z0-9._-]+; Max-Age=43200; Path=\/; HttpOnly; Secure; SameSite=Lax$/
    )
    const firstCookie = cookies[0] ?? ""
    const cookie = firstCookie.split(";")[0] ?? ""
    expect((await call("GET", "/approvals", { cookie })).status).toBe(200)
    expect((await call("GET", "/passkey/status", { cookie })).body).toEqual({
      enrolled: true,
      revoked: false,
      sessionExpiresAt: "2026-10-19T20:00:00.000Z",
      cookieKeyStands: true,
      allowCredentials: [auth.credentialId],
    })
  })

  it("enrols a device key at /device/enroll, signs the app in, and refuses a malformed body", async () => {
    const enrolmentCode = issue()
    const key = testDeviceKey()
    const malformed = await call("POST", "/device/enroll", {
      body: { code: enrolmentCode, registration: { credentialId: 1 } },
    })
    expect([malformed.status, code(malformed)]).toEqual([
      400,
      "invalid_request",
    ])
    const passkeyEnvelope = await call("POST", "/device/enroll", {
      body: {
        code: enrolmentCode,
        registration: deviceRegistration(
          key,
          await challengeFor(enrolmentCode),
          {
            type: "webauthn.create",
          }
        ),
      },
    })
    expect([passkeyEnvelope.status, code(passkeyEnvelope)]).toEqual([
      403,
      "verification_failed",
    ])
    expect(passkeyEnvelope.headers?.["set-cookie"]).toBeUndefined()
    const reply = await call("POST", "/device/enroll", {
      body: {
        code: enrolmentCode,
        registration: deviceRegistration(
          key,
          await challengeFor(enrolmentCode)
        ),
      },
    })
    expect(reply.status).toBe(200)
    expect(validateGateEnrolled(reply.body).ok).toBe(true)
    expect(credentialIds()).toEqual([key.credentialId])
    expect(codeUsed(enrolmentCode)).toBe(true)
    const rawCookies = reply.headers?.["set-cookie"]
    const cookies: readonly string[] =
      typeof rawCookies === "string" ? [rawCookies] : (rawCookies ?? [])
    const cookie = (cookies[0] ?? "").split(";")[0] ?? ""
    expect(cookie).toMatch(/^eido_gate_session=[A-Za-z0-9_-]{43}$/)
    expect(cookies[1]).toMatch(/^eido_web_session=/)
    expect((await call("GET", "/passkeys", { cookie })).body).toMatchObject({
      passkeys: [{ kind: "device", current: true }],
    })
  })

  it("answers 429 busy to repeated device enrolments in a minute", async () => {
    const body = { code: "short-code-xxxxxxxx", registration: {} }
    for (let i = 0; i < 30; i++) {
      expect((await call("POST", "/device/enroll", { body })).status).not.toBe(
        429
      )
    }
    const refused = await call("POST", "/device/enroll", { body })
    expect([refused.status, code(refused)]).toEqual([429, "busy"])
  })

  it("reports no enrolment before the code is used", async () => {
    issue()
    expect((await call("GET", "/passkey/status")).body).toEqual({
      enrolled: false,
      revoked: false,
      sessionExpiresAt: null,
      cookieKeyStands: false,
    })
  })

  it("refuses an expired code at options and at enrolment, and stores nothing", async () => {
    const enrolmentCode = issue()
    const challenge = await challengeFor(enrolmentCode)
    at = new Date(START.getTime() + 10 * MINUTE)
    const options = await call("POST", "/passkey/enroll/options", {
      body: { code: enrolmentCode },
    })
    expect([options.status, code(options)]).toEqual([
      403,
      "verification_failed",
    ])
    const reply = await call("POST", "/passkey/enroll", {
      body: {
        code: enrolmentCode,
        registration: registration(auth, challenge),
      },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(reply.headers?.["set-cookie"]).toBeUndefined()
    expect(credentialIds()).toEqual([])
    expect(lastAudit("enrolment_code.refused")).toBe(
      refusalHash("expired", enrolmentCode)
    )
    expect(loggedText(s.db)).not.toContain(enrolmentCode.replace(/-/g, ""))
  })

  it("refuses a reused code, so a second phone cannot enrol with it", async () => {
    const enrolmentCode = issue()
    const first = await challengeFor(enrolmentCode)
    const second = await challengeFor(enrolmentCode)
    const other = testAuthenticator()
    await call("POST", "/passkey/enroll", {
      body: { code: enrolmentCode, registration: registration(auth, first) },
    })
    const reply = await call("POST", "/passkey/enroll", {
      body: { code: enrolmentCode, registration: registration(other, second) },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(credentialIds()).toEqual([auth.credentialId])
    expect(lastAudit("enrolment_code.refused")).toBe(
      refusalHash("reused", enrolmentCode)
    )
    const options = await call("POST", "/passkey/enroll/options", {
      body: { code: enrolmentCode },
    })
    expect(options.status).toBe(403)
  })

  it("refuses an unknown code and leaves the issued one unused", async () => {
    const enrolmentCode = issue()
    const challenge = await challengeFor(enrolmentCode)
    const unknown = "ABCD-EFGH-JKMN-PQRS"
    const options = await call("POST", "/passkey/enroll/options", {
      body: { code: unknown },
    })
    expect(options.status).toBe(403)
    const reply = await call("POST", "/passkey/enroll", {
      body: { code: unknown, registration: registration(auth, challenge) },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(credentialIds()).toEqual([])
    expect(codeUsed(enrolmentCode)).toBe(false)
    expect(lastAudit("enrolment_code.refused")).toBe(
      refusalHash("unknown", unknown)
    )
    expect(loggedText(s.db)).not.toContain("ABCDEFGHJKMNPQRS")
  })

  it("keeps the code when the registration fails its checks", async () => {
    const enrolmentCode = issue()
    const challenge = await challengeFor(enrolmentCode)
    const bad = await call("POST", "/passkey/enroll", {
      body: {
        code: enrolmentCode,
        registration: registration(auth, challenge, {
          origin: "https://evil.example.invalid",
        }),
      },
    })
    expect([bad.status, code(bad)]).toEqual([403, "verification_failed"])
    expect(codeUsed(enrolmentCode)).toBe(false)
    const retry = await call("POST", "/passkey/enroll", {
      body: {
        code: enrolmentCode,
        registration: registration(auth, await challengeFor(enrolmentCode)),
      },
    })
    expect(retry.status).toBe(200)
  })

  it("keeps a revoked credential revoked, and refuses to enrol it again", async () => {
    enrol(auth)
    expect(revokeCredential(s.db, "admin", auth.credentialId)).toEqual({
      ok: true,
    })
    const revokedAt = s.db
      .prepare("SELECT revoked_at FROM credentials WHERE credential_id = ?")
      .get(auth.credentialId)?.["revoked_at"]
    const enrolmentCode = issue()
    const again = await call("POST", "/passkey/enroll", {
      body: {
        code: enrolmentCode,
        registration: registration(auth, await challengeFor(enrolmentCode)),
      },
    })
    expect(again.status).toBe(403)
    expect(codeUsed(enrolmentCode)).toBe(false)
    const replacement = testAuthenticator()
    const reply = await call("POST", "/passkey/enroll", {
      body: {
        code: enrolmentCode,
        registration: registration(
          replacement,
          await challengeFor(enrolmentCode)
        ),
      },
    })
    expect(reply.status).toBe(200)
    expect(
      s.db
        .prepare("SELECT revoked_at FROM credentials WHERE credential_id = ?")
        .get(auth.credentialId)?.["revoked_at"]
    ).toBe(revokedAt)
    expect(revokedAt).toEqual(expect.any(String))
  })

  it("answers 400 for a body that is not an enrolment request", async () => {
    const options = await call("POST", "/passkey/enroll/options", {
      body: { code: 7 },
    })
    expect([options.status, code(options)]).toEqual([400, "invalid_request"])
    const reply = await call("POST", "/passkey/enroll", {
      body: { code: issue() },
    })
    expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
    const raw = await call("POST", "/passkey/enroll", {
      raw: { ok: true, text: "{" },
    })
    expect(raw.status).toBe(400)
    const rawOptions = await call("POST", "/passkey/enroll/options", {
      raw: { ok: true, text: "{" },
    })
    expect(rawOptions.status).toBe(400)
  })
})

describe("phoneHandler: connector re-pin (#97)", () => {
  // "files" pins create, rename, move and trash. The server now reports bulk_move instead of
  // trash_file, so the gate disables it for drift.
  const OBSERVED = ["create_file", "rename_file", "move_file", "bulk_move"]
  const reviewed = (version = 2) =>
    manifest(
      "files",
      [
        ...FILE_OPS.filter((o) => o.name !== "trash_file"),
        {
          name: "bulk_move",
          intentKind: "file.move",
          reversibility: "reversible",
          defaultTier: "approval",
        },
      ],
      version
    )
  const REPIN = "/connector-settings/files/repin"
  const DECIDE = `${REPIN}/decision`

  function drift(): string {
    checkDrift(s.db, "files", OBSERVED)
    return manifestHash(manifest("files", FILE_OPS))
  }

  async function files() {
    const cookie = await signIn()
    const settings = await call("GET", "/connector-settings", { cookie })
    const checked = validateGateConnectorSettings(settings.body)
    if (!checked.ok) throw new Error("connector settings are invalid")
    const row = checked.value.connectors.find((c) => c.name === "files")
    if (row === undefined) throw new Error("no files connector")
    return { cookie, row }
  }

  /** Asks for the manifest that is placed now, as a page that has just listed it does. */
  const ask = (cookie: string, shown: ConnectorManifest = reviewed()) =>
    call("POST", REPIN, {
      cookie,
      body: { manifestHash: manifestHash(shown) },
    })

  async function prepare(cookie: string, shown?: ConnectorManifest) {
    const reply = await ask(cookie, shown)
    const checked = validateGateRepinPrepared(reply.body)
    if (!checked.ok) throw new Error(`re-pin not prepared: ${reply.status}`)
    return checked.value
  }

  // Built from the spec in docs/gate-signed-control-changes.md, not by the gate's own code.
  const expectedChallenge = (p: {
    id: string
    payloadHash: string
    nonce: string
  }) =>
    createHash("sha256")
      .update(
        JSON.stringify([
          "eido.control.v1",
          "manifest.pin",
          "files",
          p.id,
          p.payloadHash,
          p.nonce,
        ])
      )
      .digest("base64url")

  beforeEach(() => {
    state.reviewedManifest = (name) =>
      name === "files" ? reviewed() : undefined
  })

  it("prepares a challenge over the reviewed manifest and changes nothing until it is signed", async () => {
    const pinnedHash = drift()
    enrol(auth)
    const { cookie } = await files()
    const prepared = await prepare(cookie)
    expect(prepared.payloadHash).toBe(manifestHash(reviewed()))
    expect(prepared.challenge).toBe(expectedChallenge(prepared))
    const { row } = await files()
    expect(row).toMatchObject({ enabled: false, manifestHash: pinnedHash })
    expect(row.drift).toEqual({ added: ["bulk_move"], removed: ["trash_file"] })
  })

  it("lists all that would change when the tools are the same and only what one may do differs", async () => {
    enrol(auth)
    const looser = manifest(
      "files",
      FILE_OPS.map((o) =>
        o.name === "trash_file" ? { ...o, defaultTier: "auto" as const } : o
      ),
      2
    )
    // Keys in another order are no change.
    const { breaker, backoff } = looser.health
    state.reviewedManifest = () => ({ ...looser, health: { breaker, backoff } })
    expect(
      disableOutdatedPin(s.db, "files", state.reviewedManifest("files"))
    ).toBe(true)
    const { cookie, row } = await files()
    expect(row).toMatchObject({
      enabled: false,
      drift: { added: [], removed: [] },
      update: {
        manifestHash: manifestHash(looser),
        added: [`trash_file: defaultTier "auto"`],
        removed: [`trash_file: defaultTier "approval"`],
      },
    })
    expect((await prepare(cookie, looser)).payloadHash).toBe(
      row.update?.manifestHash
    )
  })

  it("prepares a re-pin from the file the reviewed-manifest command writes", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "eido-placed-"))
    try {
      const pinnedHash = drift()
      const code = placeReviewedManifest(
        ["reviewed.json"],
        { [DATA_DIR_ENV]: dataDir },
        () => JSON.stringify(reviewed()),
        { out: () => undefined, err: () => undefined }
      )
      expect(code).toBe(0)
      state.reviewedManifest = (name) => readReviewedManifest(dataDir, name)
      enrol(auth)
      const { cookie } = await files()
      const prepared = await prepare(cookie)
      expect(prepared.payloadHash).toBe(manifestHash(reviewed()))
      expect((await files()).row.manifestHash).toBe(pinnedHash)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it("keeps the old pin and the connector disabled when the signature is over another challenge", async () => {
    const pinnedHash = drift()
    enrol(auth)
    const { cookie } = await files()
    const prepared = await prepare(cookie)
    const refused = await call("POST", DECIDE, {
      cookie,
      body: {
        id: prepared.id,
        nonce: prepared.nonce,
        assertion: assertion(auth, "A".repeat(43)),
      },
    })
    expect([refused.status, code(refused)]).toEqual([
      403,
      "verification_failed",
    ])
    const { row } = await files()
    expect(row).toMatchObject({ enabled: false, manifestHash: pinnedHash })
    expect(row.drift).toBeDefined()
  })

  it("refuses a request with no assertion", async () => {
    drift()
    enrol(auth)
    const { cookie } = await files()
    const prepared = await prepare(cookie)
    const reply = await call("POST", DECIDE, {
      cookie,
      body: { id: prepared.id, nonce: prepared.nonce },
    })
    expect(reply.status).toBe(400)
    expect((await files()).row.enabled).toBe(false)
  })

  it("pins the reviewed manifest and enables the connector on a valid signature, once", async () => {
    drift()
    enrol(auth)
    const { cookie } = await files()
    const prepared = await prepare(cookie)
    const body = {
      id: prepared.id,
      nonce: prepared.nonce,
      assertion: assertion(auth, prepared.challenge),
    }
    const done = await call("POST", DECIDE, { cookie, body })
    const result = validateGateRepinResult(done.body)
    expect(result.ok && result.value).toEqual({
      connector: "files",
      manifestHash: manifestHash(reviewed()),
    })
    const { row } = await files()
    expect(row).toMatchObject({
      enabled: true,
      manifestHash: manifestHash(reviewed()),
    })
    expect(row).not.toHaveProperty("drift")
    const pinned = auditRows(s.db).filter(
      (r) => r.action === "connector.pinned" && r.target === "files"
    )
    expect(pinned).toHaveLength(2)
    expect(JSON.stringify(auditRows(s.db))).not.toContain("bulk_move")
    const replay = await call("POST", DECIDE, { cookie, body })
    expect(replay.status).toBe(409)
  })

  it("refuses a manifest that changed after the owner prepared it", async () => {
    drift()
    enrol(auth)
    const { cookie } = await files()
    const prepared = await prepare(cookie)
    const changed = reviewed()
    changed.description = "swapped after preparation"
    state.reviewedManifest = () => changed
    const reply = await call("POST", DECIDE, {
      cookie,
      body: {
        id: prepared.id,
        nonce: prepared.nonce,
        assertion: assertion(auth, prepared.challenge),
      },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect((await files()).row.enabled).toBe(false)
  })

  it.each([
    ["no session", "POST", "/connector-settings/files/repin", 401],
    [
      "no session on decision",
      "POST",
      "/connector-settings/files/repin/decision",
      401,
    ],
  ])("%s", async (_name, method, path, status) => {
    drift()
    expect((await call(method, path, { body: {} })).status).toBe(status)
  })

  it("refuses a connector that is not disabled for drift", async () => {
    enrol(auth)
    const cookie = await signIn()
    const reply = await call("POST", "/connector-settings/mail/repin", {
      cookie,
      body: { manifestHash: "a".repeat(64) },
    })
    expect([reply.status, code(reply)]).toEqual([409, "unavailable"])
  })

  it("answers 404 for a connector that is not pinned", async () => {
    enrol(auth)
    const cookie = await signIn()
    const reply = await call("POST", "/connector-settings/nope/repin", {
      cookie,
      body: { manifestHash: "a".repeat(64) },
    })
    expect(reply.status).toBe(404)
  })

  it("refuses when no reviewed manifest is placed", async () => {
    drift()
    enrol(auth)
    const { cookie } = await files()
    state.reviewedManifest = () => undefined
    expect((await ask(cookie)).status).toBe(409)
  })

  it("refuses a reviewed manifest whose tools differ from what the server reports", async () => {
    drift()
    enrol(auth)
    const { cookie } = await files()
    const other = manifest("files", FILE_OPS, 2)
    state.reviewedManifest = () => other
    const reply = await ask(cookie, other)
    expect(reply.status).toBe(409)
    expect(JSON.stringify(reply.body)).toContain("does not match")
    // What cannot be signed is not offered for review.
    expect((await files()).row).not.toHaveProperty("update")
  })

  it("refuses a reviewed manifest that does not raise the version", async () => {
    drift()
    enrol(auth)
    const { cookie } = await files()
    state.reviewedManifest = () => reviewed(1)
    expect((await ask(cookie)).status).toBe(422)
  })

  it("refuses a reviewed manifest that is not valid JSON or is for another connector", async () => {
    drift()
    enrol(auth)
    const { cookie } = await files()
    state.reviewedManifest = () => null
    expect((await ask(cookie)).status).toBe(422)
    state.reviewedManifest = () => ({ ...reviewed(), name: "mail" })
    expect((await ask(cookie)).status).toBe(422)
  })

  it("treats a throwing manifest reader as no manifest", async () => {
    drift()
    enrol(auth)
    const { cookie } = await files()
    state.reviewedManifest = () => {
      throw new Error("unreadable")
    }
    expect((await ask(cookie)).status).toBe(409)
  })

  it.each([{}, { manifest: reviewed() }, { manifestHash: "x" }])(
    "refuses a prepare that does not name what was shown, as %o",
    async (body) => {
      drift()
      enrol(auth)
      const { cookie } = await files()
      expect((await call("POST", REPIN, { cookie, body })).status).toBe(400)
    }
  )

  it("invariant: lists everything that changed on a connector that was turned off, not its tools only", async () => {
    drift()
    enrol(auth)
    const wider = {
      ...reviewed(),
      egress: {
        hosts: [
          {
            host: "files.example.invalid",
            methods: ["POST" as const],
            pathPrefixes: ["/v1"],
          },
        ],
      },
    }
    state.reviewedManifest = () => wider
    const { cookie, row } = await files()
    expect(row.drift).toEqual({ added: ["bulk_move"], removed: ["trash_file"] })
    expect(row.update?.manifestHash).toBe(manifestHash(wider))
    expect(row.update?.added).toEqual(
      expect.arrayContaining([
        "bulk_move",
        "network: POST files.example.invalid/v1 and below",
      ])
    )
    expect(row.update?.removed).toContain("trash_file")

    // The same tools, and other hosts than were shown: the names alone would let it through.
    const stale = await ask(cookie, reviewed())
    expect([stale.status, code(stale)]).toEqual([409, "stale"])
    expect((await ask(cookie, wider)).status).toBe(200)
  })

  describe("turned off because eido's own copy is newer", () => {
    const moved = (version: number, host: string) => ({
      ...manifest("files", FILE_OPS, version),
      egress: {
        hosts: [{ host, methods: ["GET" as const], pathPrefixes: ["/files"] }],
      },
    })

    it("shows what moved though no tool did, and one signature turns it on again", async () => {
      const newer = moved(2, "new.example.invalid")
      expect(disableOutdatedPin(s.db, "files", newer)).toBe(true)
      expect(getConnectorState(s.db, "files")?.drift).toEqual({
        added: [],
        removed: [],
        manifestHash: manifestHash(newer),
      })
      state.reviewedManifest = () => newer
      enrol(auth)
      const { cookie, row } = await files()
      expect(row.drift).toEqual({ added: [], removed: [] })
      expect(row.update?.added).toContain(
        "network: GET new.example.invalid/files and below"
      )
      const reply = await ask(cookie, newer)
      const prepared = validateGateRepinPrepared(reply.body)
      if (!prepared.ok) throw new Error("not prepared")
      const done = await call("POST", DECIDE, {
        cookie,
        body: {
          id: prepared.value.id,
          nonce: prepared.value.nonce,
          assertion: assertion(auth, prepared.value.challenge),
        },
      })
      expect(done.status).toBe(200)
      expect((await files()).row).toMatchObject({
        enabled: true,
        manifestHash: manifestHash(newer),
      })
    })

    it.each<[string, () => void]>([
      ["now", () => undefined],
      [
        "before the hash was kept",
        () =>
          s.db
            .prepare(
              `UPDATE connectors SET drift_json = '{"added":[],"removed":[]}' WHERE name = 'files'`
            )
            .run(),
      ],
    ])(
      "one turned off %s follows the copy to a still newer one with other tools",
      async (_, before) => {
        const first = {
          ...moved(2, "new.example.invalid"),
          operations: reviewed().operations.filter(
            ({ name }) => name !== "bulk_move"
          ),
        }
        disableOutdatedPin(s.db, "files", first)
        expect(getConnectorState(s.db, "files")?.drift).toMatchObject({
          added: [],
          removed: ["trash_file"],
        })
        before()
        const newest = {
          ...reviewed(3),
          egress: moved(3, "newest.example.invalid").egress,
        }
        state.reviewedManifest = () => newest
        enrol(auth)
        const { cookie, row } = await files()
        expect(row.update?.added).toEqual(
          expect.arrayContaining([
            "bulk_move",
            "network: GET newest.example.invalid/files and below",
          ])
        )
        const old = await ask(cookie, first)
        expect(code(old)).toBe("stale")
        expect((await ask(cookie, newest)).status).toBe(200)
      }
    )
  })
})

describe("phoneHandler: a newer reviewed manifest for a connector that is on", () => {
  const newer = (version = 2) => ({
    ...manifest(
      "files",
      FILE_OPS.filter((o) => o.name !== "trash_file"),
      version
    ),
    egress: {
      hosts: [
        {
          host: "files.example.invalid",
          methods: ["POST" as const],
          pathPrefixes: ["/v1"],
        },
      ],
    },
  })
  const REPIN = "/connector-settings/files/repin"

  async function files(cookie: string) {
    const settings = await call("GET", "/connector-settings", { cookie })
    const checked = validateGateConnectorSettings(settings.body)
    if (!checked.ok) throw new Error("connector settings are invalid")
    return checked.value.connectors.find((c) => c.name === "files")
  }

  async function prepare(cookie: string) {
    const reply = await call("POST", REPIN, {
      cookie,
      body: { manifestHash: manifestHash(newer()) },
    })
    const checked = validateGateRepinPrepared(reply.body)
    if (!checked.ok) throw new Error(`re-pin not prepared: ${reply.status}`)
    return checked.value
  }

  const pinnedHash = () => {
    const pinned = getConnectorState(s.db, "files")
    if (pinned === undefined) throw new Error("no files connector")
    return manifestHash(pinned.manifest)
  }

  beforeEach(() => {
    state.reviewedManifest = (name) => (name === "files" ? newer() : undefined)
  })

  it("lists what it would add and remove, and keeps the connector on its pin", async () => {
    enrol(auth)
    const row = await files(await signIn())
    expect(row).toMatchObject({
      enabled: true,
      manifestHash: manifestHash(manifest("files", FILE_OPS)),
    })
    expect(row).not.toHaveProperty("drift")
    expect(row?.update?.added).toContain(
      "network: POST files.example.invalid/v1 and below"
    )
    expect(row?.update?.removed).toContain("trash_file")
    expect(row?.update?.manifestHash).toBe(manifestHash(newer()))
  })

  it.each([
    ["the same version", () => newer(1)],
    ["another connector's manifest", () => ({ ...newer(), name: "mail" })],
    ["one that is not valid", () => ({ name: "files", version: 9 })],
    ["none", () => undefined],
  ])("offers nothing for %s, and refuses to prepare it", async (_n, read) => {
    enrol(auth)
    state.reviewedManifest = read
    const cookie = await signIn()
    expect(await files(cookie)).not.toHaveProperty("update")
    const reply = await call("POST", REPIN, {
      cookie,
      body: { manifestHash: manifestHash(newer()) },
    })
    expect([reply.status, code(reply)]).toEqual([409, "unavailable"])
  })

  it("replaces the pin only on a signature over that manifest, once", async () => {
    enrol(auth)
    const before = pinnedHash()
    const cookie = await signIn()
    const first = await prepare(cookie)
    expect(first.payloadHash).toBe(manifestHash(newer()))
    const refused = await call("POST", `${REPIN}/decision`, {
      cookie,
      body: {
        id: first.id,
        nonce: first.nonce,
        assertion: assertion(auth, "A".repeat(43)),
      },
    })
    expect(refused.status).toBe(403)
    expect(pinnedHash()).toBe(before)

    const second = await prepare(cookie)
    const body = {
      id: second.id,
      nonce: second.nonce,
      assertion: assertion(auth, second.challenge),
    }
    const done = await call("POST", `${REPIN}/decision`, { cookie, body })
    expect(done.status).toBe(200)
    const row = await files(cookie)
    expect(row).toMatchObject({
      enabled: true,
      manifestHash: manifestHash(newer()),
    })
    expect(row).not.toHaveProperty("update")
    const replay = await call("POST", `${REPIN}/decision`, { cookie, body })
    expect(replay.status).toBe(409)
  })

  it("refuses a manifest that changed after the owner prepared it", async () => {
    enrol(auth)
    const before = pinnedHash()
    const cookie = await signIn()
    const prepared = await prepare(cookie)
    state.reviewedManifest = () => ({ ...newer(), description: "swapped" })
    const reply = await call("POST", `${REPIN}/decision`, {
      cookie,
      body: {
        id: prepared.id,
        nonce: prepared.nonce,
        assertion: assertion(auth, prepared.challenge),
      },
    })
    expect(reply.status).toBe(403)
    expect(pinnedHash()).toBe(before)
  })
})

describe("phoneHandler: allowed folders (#574)", () => {
  const CANONICAL = {
    path: "/srv/owner/notes",
    dev: "16777230",
    ino: "4242",
    trashDir: ".eido-trash",
  }
  const OTHER = {
    path: "/srv/owner/scans",
    dev: "16777230",
    ino: "4343",
    trashDir: ".eido-trash",
  }
  // The phone names a folder as the owner typed it; the gate's helper resolves it.
  const REQUESTED = {
    roots: [
      { id: "notes", path: "/srv/owner/./notes/", trashDir: ".eido-trash" },
    ],
  }
  const STORED = { roots: [{ id: "notes", root: CANONICAL }] }

  type Prepared = {
    id: string
    purpose: string
    target: string
    payloadHash: string
    nonce: string
    challenge: string
    roots: unknown
  }

  function isPrepared(value: unknown): value is Prepared {
    return (
      typeof value === "object" &&
      value !== null &&
      ["id", "purpose", "target", "payloadHash", "nonce", "challenge"].every(
        (key) => typeof Reflect.get(value, key) === "string"
      ) &&
      "roots" in value
    )
  }

  // Built from the spec in docs/gate-signed-control-changes.md, not by the gate's own code.
  const challengeFor = (
    target: string,
    p: Omit<Prepared, "roots" | "challenge" | "purpose" | "target">
  ) =>
    createHash("sha256")
      .update(
        JSON.stringify([
          "eido.control.v1",
          "policy.set",
          target,
          p.id,
          p.payloadHash,
          p.nonce,
        ])
      )
      .digest("base64url")

  const identified: string[] = []

  beforeEach(() => {
    identified.length = 0
    state.fileHelper = (request) => {
      if (request.op !== "identify")
        return Promise.resolve({
          ok: false,
          code: "invalid_path",
          message: "only identify is expected",
        })
      identified.push(request.path)
      const root = request.path.includes("scans") ? OTHER : CANONICAL
      return Promise.resolve({
        ok: true,
        op: "identify",
        canonicalPath: root.path,
        dev: root.dev,
        ino: root.ino,
      })
    }
  })

  async function prepare(cookie: string, body: unknown = REQUESTED) {
    const reply = await call("POST", "/file-roots/prepare", { cookie, body })
    if (reply.status !== 200 || !isPrepared(reply.body))
      throw new Error(`file roots not prepared: ${reply.status}`)
    return reply.body
  }

  function signed(prepared: Prepared, target = "file-roots") {
    return {
      id: prepared.id,
      nonce: prepared.nonce,
      assertion: assertion(auth, challengeFor(target, prepared)),
    }
  }

  async function stored(cookie: string): Promise<unknown> {
    const reply = await call("GET", "/file-roots", { cookie })
    expect(reply.status).toBe(200)
    return reply.body
  }

  function rootChanges(): number {
    return auditRows(s.db).filter((r) => r.action === "files.roots.changed")
      .length
  }

  // The no-cookie and forged-cookie cases run with the other gated routes above.
  it("401s an expired session before the helper is asked anything", async () => {
    enrol(auth)
    const cookie = await signIn()
    at = new Date(START.getTime() + 13 * HOUR)
    const reply = await call("POST", "/file-roots/prepare", {
      cookie,
      body: REQUESTED,
    })
    expect(reply.status).toBe(401)
    expect(identified).toEqual([])
  })

  it("returns no roots before any are approved", async () => {
    enrol(auth)
    const cookie = await signIn()
    expect(await stored(cookie)).toEqual({ roots: [] })
  })

  it("prepares over the helper's canonical path and identity, not the path the phone sent", async () => {
    enrol(auth)
    const cookie = await signIn()
    const prepared = await prepare(cookie)
    expect(identified).toEqual(["/srv/owner/./notes/"])
    expect(prepared).toMatchObject({
      purpose: "policy.set",
      target: "file-roots",
      roots: STORED,
    })
    expect(prepared.challenge).toBe(challengeFor("file-roots", prepared))
    expect(JSON.stringify(prepared)).not.toContain("/./notes/")
    expect(await stored(cookie)).toEqual({ roots: [] })
  })

  it("answers 503 when the gate has no file helper, and prepares nothing", async () => {
    delete state.fileHelper
    enrol(auth)
    const cookie = await signIn()
    const reply = await call("POST", "/file-roots/prepare", {
      cookie,
      body: REQUESTED,
    })
    expect([reply.status, code(reply)]).toEqual([503, "unavailable"])
    expect(
      s.db
        .prepare(
          "SELECT COUNT(*) AS n FROM control_approvals WHERE target = 'file-roots'"
        )
        .get()?.["n"]
    ).toBe(0)
  })

  it("refuses a prepare body with fields beyond id, path and trashDir", async () => {
    enrol(auth)
    const cookie = await signIn()
    const reply = await call("POST", "/file-roots/prepare", {
      cookie,
      body: {
        roots: [{ ...REQUESTED.roots[0], dev: "1", ino: "2" }],
      },
    })
    expect(reply.status).toBe(400)
    expect(identified).toEqual([])
  })

  it("stores the roots and audits the change on a valid owner signature", async () => {
    enrol(auth)
    const cookie = await signIn()
    const prepared = await prepare(cookie)
    const done = await call("POST", "/file-roots/complete", {
      cookie,
      body: { roots: prepared.roots, authorization: signed(prepared) },
    })
    expect([done.status, done.body]).toEqual([200, { saved: true }])
    expect(await stored(cookie)).toEqual(STORED)
    const changed = auditRows(s.db).filter(
      (r) => r.action === "files.roots.changed"
    )
    expect(changed).toMatchObject([{ actor: "approver", target: "file-roots" }])
    expect(JSON.stringify(auditRows(s.db))).not.toContain(CANONICAL.path)
  })

  it("stores nothing for an unsigned completion", async () => {
    enrol(auth)
    const cookie = await signIn()
    const prepared = await prepare(cookie)
    for (const authorization of [
      {},
      { id: prepared.id, nonce: prepared.nonce },
    ]) {
      const reply = await call("POST", "/file-roots/complete", {
        cookie,
        body: { roots: prepared.roots, authorization },
      })
      expect(reply.status).toBe(409)
    }
    expect(await stored(cookie)).toEqual({ roots: [] })
    expect(rootChanges()).toBe(0)
  })

  it("stores nothing for a signature over another challenge or other roots", async () => {
    enrol(auth)
    const cookie = await signIn()
    const prepared = await prepare(cookie)
    const overOther = await call("POST", "/file-roots/complete", {
      cookie,
      body: {
        roots: prepared.roots,
        authorization: {
          id: prepared.id,
          nonce: prepared.nonce,
          assertion: assertion(auth, "A".repeat(43)),
        },
      },
    })
    const changedRoots = await call("POST", "/file-roots/complete", {
      cookie,
      body: {
        roots: { roots: [{ id: "notes", root: OTHER }] },
        authorization: signed(prepared),
      },
    })
    expect([overOther.status, changedRoots.status]).toEqual([409, 409])
    expect(await stored(cookie)).toEqual({ roots: [] })
    expect(rootChanges()).toBe(0)
  })

  it("stores nothing for an authorization of another policy target", async () => {
    enrol(auth)
    const cookie = await signIn()
    await prepare(cookie)
    const permissions = prepareControlApproval(
      s.db,
      "policy.set",
      "permissions",
      STORED
    )
    const reply = await call("POST", "/file-roots/complete", {
      cookie,
      body: {
        roots: STORED,
        authorization: {
          id: permissions.id,
          nonce: permissions.nonce,
          assertion: assertion(auth, challengeFor("permissions", permissions)),
        },
      },
    })
    expect(reply.status).toBe(409)
    expect(await stored(cookie)).toEqual({ roots: [] })
    expect(rootChanges()).toBe(0)
  })

  it("stores nothing for a challenge a newer prepare superseded", async () => {
    enrol(auth)
    const cookie = await signIn()
    const stale = await prepare(cookie)
    await prepare(cookie)
    const reply = await call("POST", "/file-roots/complete", {
      cookie,
      body: { roots: stale.roots, authorization: signed(stale) },
    })
    expect(reply.status).toBe(409)
    expect(await stored(cookie)).toEqual({ roots: [] })
  })

  it("refuses a replayed completion and keeps the roots approved since", async () => {
    enrol(auth)
    const cookie = await signIn()
    const first = await prepare(cookie)
    const firstBody = { roots: first.roots, authorization: signed(first) }
    expect(
      (await call("POST", "/file-roots/complete", { cookie, body: firstBody }))
        .status
    ).toBe(200)
    const scans = {
      roots: [
        { id: "scans", path: "/srv/owner/scans", trashDir: ".eido-trash" },
      ],
    }
    const second = await prepare(cookie, scans)
    expect(
      (
        await call("POST", "/file-roots/complete", {
          cookie,
          body: { roots: second.roots, authorization: signed(second) },
        })
      ).status
    ).toBe(200)
    const replay = await call("POST", "/file-roots/complete", {
      cookie,
      body: firstBody,
    })
    expect(replay.status).toBe(409)
    expect(await stored(cookie)).toEqual({
      roots: [{ id: "scans", root: OTHER }],
    })
    expect(rootChanges()).toBe(2)
  })

  it("serves the routes below the /api/gate base path the web app uses", async () => {
    enrol(auth)
    const cookie = await signIn()
    const reply = await call("GET", "/api/gate/file-roots", {
      cookie,
      basePath: "/api/gate",
    })
    expect([reply.status, reply.body]).toEqual([200, { roots: [] }])
  })
})

describe("phoneHandler: step-up", () => {
  async function stepUp(cookie: string, who = auth, signCount = 1) {
    const options = await call("POST", "/auth/step-up/options", { cookie })
    const parsed = validateGateLoginOptions(options.body)
    if (!parsed.ok) throw new Error("step-up options do not match the schema")
    return call("POST", "/auth/step-up", {
      cookie,
      body: {
        assertion: assertion(who, parsed.value.challenge, { signCount }),
      },
    })
  }

  it("elevates the session for five minutes and reports when it ends", async () => {
    enrol(auth)
    const cookie = await signIn()
    expect((await call("GET", "/auth/step-up", { cookie })).body).toEqual({
      expiresAt: null,
    })
    const reply = await stepUp(cookie)
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ expiresAt: "2026-10-19T08:05:00.000Z" })
    expect((await call("GET", "/auth/step-up", { cookie })).body).toEqual({
      expiresAt: "2026-10-19T08:05:00.000Z",
    })
    at = new Date(START.getTime() + 5 * 60 * 1000)
    expect((await call("GET", "/auth/step-up", { cookie })).body).toEqual({
      expiresAt: null,
    })
  })

  it("refuses a step-up by another passkey with 403 verification_failed", async () => {
    const other = testAuthenticator()
    enrol(auth)
    enrol(other)
    const cookie = await signIn()
    const reply = await stepUp(cookie, other)
    expect(reply.status).toBe(403)
    expect(code(reply)).toBe("verification_failed")
    expect((await call("GET", "/auth/step-up", { cookie })).body).toEqual({
      expiresAt: null,
    })
  })

  it("needs a session for every step-up route", async () => {
    for (const [method, path] of [
      ["POST", "/auth/step-up/options"],
      ["POST", "/auth/step-up"],
      ["GET", "/auth/step-up"],
    ] as const) {
      const reply = await call(method, path, { body: {} })
      expect(reply.status).toBe(401)
      expect(code(reply)).toBe("unauthenticated")
    }
  })

  it("refuses an assertion without user verification", async () => {
    enrol(auth)
    const cookie = await signIn()
    const options = await call("POST", "/auth/step-up/options", { cookie })
    const parsed = validateGateLoginOptions(options.body)
    if (!parsed.ok) throw new Error("step-up options do not match the schema")
    const reply = await call("POST", "/auth/step-up", {
      cookie,
      body: {
        assertion: assertion(auth, parsed.value.challenge, {
          signCount: 1,
          flags: FLAG_UP,
        }),
      },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
  })

  it("rejects a step-up body that is not a login request", async () => {
    enrol(auth)
    const cookie = await signIn()
    const reply = await call("POST", "/auth/step-up", {
      cookie,
      body: { nope: true },
    })
    expect(reply.status).toBe(400)
    expect(code(reply)).toBe("invalid_request")
  })
})

describe("tierRefusal", () => {
  const tokenOf = (cookie: string) => cookie.split("=")[1]

  it("lets public routes through with no session", () => {
    expect(
      tierRefusal(
        "public",
        "/admin/example",
        s.db,
        new Map(),
        undefined,
        () => at
      )
    ).toBeUndefined()
  })

  it("refuses session, signed and elevated routes without a session", () => {
    for (const tier of ["session", "signed", "elevated"] as const) {
      const reply = tierRefusal(
        tier,
        "/admin/example",
        s.db,
        new Map(),
        undefined,
        () => at
      )
      expect(reply?.status).toBe(401)
      expect(reply === undefined ? undefined : code(reply)).toBe(
        "unauthenticated"
      )
    }
  })

  it("refuses an elevated route to a session without a step-up, with 403 step_up_required", async () => {
    enrol(auth)
    const token = tokenOf(await signIn())
    expect(
      tierRefusal("session", "/admin/example", s.db, new Map(), token, () => at)
    ).toBeUndefined()
    const reply = tierRefusal(
      "elevated",
      "/admin/example",
      s.db,
      new Map(),
      token,
      () => at
    )
    expect(reply?.status).toBe(403)
    expect(reply === undefined ? undefined : code(reply)).toBe(
      "step_up_required"
    )
  })

  it("lets an elevated route through while the step-up lasts", async () => {
    enrol(auth)
    const token = tokenOf(await signIn())
    const elevations = new Map([
      [
        createHash("sha256")
          .update(token ?? "")
          .digest("hex"),
        {
          credentialId: auth.credentialId,
          until: new Date(START.getTime() + 60_000),
        },
      ],
    ])
    expect(
      tierRefusal(
        "elevated",
        "/admin/example",
        s.db,
        elevations,
        token,
        () => at
      )
    ).toBeUndefined()
    const used = auditRows(s.db).at(-1)
    expect([used?.action, used?.target]).toEqual([
      "session.elevation_used",
      "/admin/example",
    ])
  })

  it("does not take an elevation in place of a signed route's own assertion", async () => {
    enrol(auth)
    const cookie = await signIn()
    const stepped = await call("POST", "/auth/step-up/options", { cookie })
    const parsed = validateGateLoginOptions(stepped.body)
    if (!parsed.ok) throw new Error("step-up options do not match the schema")
    const elevated = await call("POST", "/auth/step-up", {
      cookie,
      body: {
        assertion: assertion(auth, parsed.value.challenge, { signCount: 1 }),
      },
    })
    expect(elevated.status).toBe(200)
    const id = pendingSend()
    const reply = await call("POST", `/approvals/${id}/decision`, {
      cookie,
      body: { intentId: id, decision: "approved", ...shownNow(s.db, id) },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    expect(intentState(id)).toBe("pending")
  })
})

describe("phoneHandler: admin routes (#659)", () => {
  const JOBS = { processes: [], tasks: [] }
  const SETUP: StackSetup = {
    install: { platform: "darwin", plane: "single" },
    facts: [],
    records: [],
    repaired: [],
  }
  const seen: string[] = []

  beforeEach(() => {
    seen.length = 0
    const answer =
      <T>(name: string, value: T) =>
      (...args: unknown[]) => {
        seen.push(`${name} ${JSON.stringify(args)}`)
        return Promise.resolve(value)
      }
    state.supervisor = {
      jobs: answer("jobs", JOBS),
      start: answer("start", JOBS),
      stop: answer("stop", JOBS),
      restart: answer("restart", JOBS),
      models: answer("models", { active: "small", profiles: [] }),
      useModel: answer("useModel", { active: "small", profiles: [] }),
      fetchModel: answer("fetchModel", JOBS),
      settings: answer("settings", { sha256: null, settings: {} }),
      writeSettings: answer("writeSettings", { sha256: null, settings: {} }),
      loginItem: answer("loginItem", { enabled: false }),
      setLoginItem: answer("setLoginItem", { enabled: true }),
      update: answer("update", { daily: false, looking: false }),
      lookForUpdate: answer("lookForUpdate", { daily: false, looking: false }),
      offerUpdateAgain: answer("offerUpdateAgain", {
        daily: false,
        looking: false,
      }),
      updateSeen: answer("updateSeen", { daily: false, looking: false }),
      startUpdate: answer("startUpdate", { daily: false, looking: false }),
      setup: answer("setup", SETUP),
      recordSetup: answer("recordSetup", SETUP),
      changeSettings: answer("changeSettings", SETUP),
      repair: answer("repair", SETUP),
    }
  })

  async function elevate(cookie: string) {
    const options = await call("POST", "/auth/step-up/options", { cookie })
    const parsed = validateGateLoginOptions(options.body)
    if (!parsed.ok) throw new Error("step-up options do not match the schema")
    const reply = await call("POST", "/auth/step-up", {
      cookie,
      body: {
        assertion: assertion(auth, parsed.value.challenge, { signCount: 1 }),
      },
    })
    if (reply.status !== 200) throw new Error("step-up refused")
  }

  it.each([
    ["GET", "/admin/stack"],
    ["GET", "/admin/models"],
    ["POST", "/admin/stack/start"],
    ["POST", "/admin/models/small/use"],
    ["GET", "/admin/login-item"],
    ["POST", "/admin/login-item"],
    ["GET", "/setup"],
    ["POST", "/setup/records"],
    ["POST", "/setup/settings"],
    ["POST", "/setup/repairs"],
  ])("refuses %s %s without a session", async (method, path) => {
    const reply = await call(method, path, { body: { names: ["core"] } })
    expect([reply.status, code(reply)]).toEqual([401, "unauthenticated"])
    expect(seen).toEqual([])
  })

  it("shows the setup with a session, and repairs or changes a setting only after a step-up", async () => {
    enrol(auth)
    const cookie = await signIn()
    expect((await call("GET", "/setup", { cookie })).status).toBe(200)
    const repair = { repair: "start-core" }
    const body = { set: [{ key: "EIDO_FILES_SYNC", value: "1" }] }
    for (const [path, wanted] of [
      ["/setup/repairs", repair],
      ["/setup/settings", body],
    ] as const) {
      const refused = await call("POST", path, { cookie, body: wanted })
      expect([refused.status, code(refused)]).toEqual([403, "step_up_required"])
    }
    expect(seen).toEqual(["setup []"])
    await elevate(cookie)
    expect(
      (await call("POST", "/setup/repairs", { cookie, body: repair })).status
    ).toBe(202)
    expect(seen.at(-1)).toBe(`repair ${JSON.stringify([repair])}`)
    const changed = await call("POST", "/setup/settings", { cookie, body })
    expect(changed.status).toBe(202)
    expect(seen.at(-1)).toBe(`changeSettings ${JSON.stringify([body])}`)
  })

  it("reads the stack and models with a session alone", async () => {
    enrol(auth)
    const cookie = await signIn()
    expect((await call("GET", "/admin/stack", { cookie })).body).toEqual({
      supervisor: "available",
      jobs: JOBS,
    })
    expect((await call("GET", "/admin/models", { cookie })).status).toBe(200)
    expect(seen).toEqual(["jobs []", "models []"])
  })

  it.each([
    ["/admin/stack/start", { names: ["core"] }],
    ["/admin/stack/restart", { names: ["llama"] }],
    ["/admin/models/small/use", {}],
    ["/admin/models/small/fetch", {}],
    ["/admin/login-item", { enabled: true }],
  ])("refuses %s to a session without a step-up", async (path, body) => {
    enrol(auth)
    const cookie = await signIn()
    const reply = await call("POST", path, { cookie, body })
    expect([reply.status, code(reply)]).toEqual([403, "step_up_required"])
    expect(seen).toEqual([])
  })

  it("relays stack and model changes once the session is stepped up", async () => {
    enrol(auth)
    const cookie = await signIn()
    await elevate(cookie)
    const stopped = await call("POST", "/admin/stack/stop", {
      cookie,
      body: { names: ["core", "llama"] },
    })
    expect(stopped.status).toBe(202)
    const fetched = await call("POST", "/admin/models/large/fetch", { cookie })
    expect(fetched.status).toBe(202)
    expect(seen).toEqual(['stop [["core","llama"]]', 'fetchModel ["large"]'])
  })

  it("stops the stack and turns start at login off with the session alone", async () => {
    enrol(auth)
    const cookie = await signIn()
    const stopped = await call("POST", "/admin/stack/stop", {
      cookie,
      body: { names: ["core"] },
    })
    const off = await call("POST", "/admin/login-item", {
      cookie,
      body: { enabled: false },
    })
    expect([stopped.status, off.status]).toEqual([202, 200])
    expect(seen).toEqual(['stop [["core"]]', "setLoginItem [false]"])
    // Only what the body says turns it off: anything else is refused before it is passed on.
    const odd = await call("POST", "/admin/login-item", {
      cookie,
      body: { enabled: "true" },
    })
    expect(odd.status).toBe(400)
    expect(seen).toHaveLength(2)
  })

  it("reads start at login with a session and turns it on after a step-up (#664)", async () => {
    enrol(auth)
    const cookie = await signIn()
    const read = await call("GET", "/admin/login-item", { cookie })
    expect([read.status, read.body]).toEqual([200, { enabled: false }])
    await elevate(cookie)
    const changed = await call("POST", "/admin/login-item", {
      cookie,
      body: { enabled: true },
    })
    expect([changed.status, changed.body]).toEqual([200, { enabled: true }])
    expect(seen).toEqual(["loginItem []", "setLoginItem [true]"])
  })

  it("never lets the web app stop the gate or itself", async () => {
    enrol(auth)
    const cookie = await signIn()
    await elevate(cookie)
    const reply = await call("POST", "/admin/stack/stop", {
      cookie,
      body: { names: ["gate", "web"] },
    })
    expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
    expect(seen).toEqual([])
  })

  it("reports the stack as unavailable when the gate has no supervisor socket", async () => {
    delete state.supervisor
    enrol(auth)
    const cookie = await signIn()
    expect((await call("GET", "/admin/stack", { cookie })).body).toEqual({
      supervisor: "unavailable",
    })
    const models = await call("GET", "/admin/models", { cookie })
    expect([models.status, code(models)]).toEqual([
      503,
      "supervisor_unavailable",
    ])
  })
})

describe("phoneHandler: enrolment codes from the web app (#660)", () => {
  async function prepare(cookie: string) {
    const reply = await call("POST", "/admin/enrolment-codes/prepare", {
      cookie,
    })
    expect(reply.status).toBe(200)
    const parsed = validateGateEnrolmentCodePrepared(reply.body)
    if (!parsed.ok) throw new Error("the ceremony does not match the schema")
    return parsed.value
  }

  it("needs a session to prepare or issue", async () => {
    for (const path of [
      "/admin/enrolment-codes/prepare",
      "/admin/enrolment-codes",
    ]) {
      const reply = await call("POST", path, { body: {} })
      expect([reply.status, code(reply)]).toEqual([401, "unauthenticated"])
    }
  })

  it("issues a working code once the passkey signs the ceremony, and keeps it out of the audit", async () => {
    enrol(auth)
    const cookie = await signIn()
    const ceremony = await prepare(cookie)
    const authorization = controlAuthorization(s.db, ceremony)
    const reply = await call("POST", "/admin/enrolment-codes", {
      cookie,
      body: { approval: authorization.request },
    })
    expect(reply.status).toBe(201)
    const issued = validateGateEnrolmentCode(reply.body)
    if (!issued.ok) throw new Error("the code does not match the schema")
    expect(
      checkEnrolmentCode(s.db, "phone", issued.value.code, () => at).ok
    ).toBe(true)
    const raw = issued.value.code.replaceAll("-", "")
    expect(loggedText(s.db)).not.toContain(raw)
    expect(loggedText(s.db)).not.toContain(issued.value.code)
    expect(auditRows(s.db).map((row) => row.action)).toContain(
      "enrolment_code.issued"
    )
  })

  it("issues nothing without a valid assertion", async () => {
    enrol(auth)
    const cookie = await signIn()
    const ceremony = await prepare(cookie)
    const authorization = controlAuthorization(s.db, ceremony)
    const request = authorization.request
    if (typeof request !== "object" || request === null)
      throw new Error("no approval")
    const forged = { ...request, nonce: "A".repeat(43) }
    const reply = await call("POST", "/admin/enrolment-codes", {
      cookie,
      body: { approval: forged },
    })
    expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    const unsigned = await call("POST", "/admin/enrolment-codes", {
      cookie,
      body: {},
    })
    expect(unsigned.status).toBe(400)
    expect(
      s.db.prepare("SELECT COUNT(*) AS n FROM enrolment_codes").get()?.["n"]
    ).toBe(0)
  })

  it("refuses a ceremony used twice or superseded by a newer one", async () => {
    enrol(auth)
    const cookie = await signIn()
    const first = controlAuthorization(s.db, await prepare(cookie))
    const second = controlAuthorization(s.db, await prepare(cookie))
    const stale = await call("POST", "/admin/enrolment-codes", {
      cookie,
      body: { approval: first.request },
    })
    expect([stale.status, code(stale)]).toEqual([409, "stale"])
    const used = await call("POST", "/admin/enrolment-codes", {
      cookie,
      body: { approval: second.request },
    })
    expect(used.status).toBe(201)
    const again = await call("POST", "/admin/enrolment-codes", {
      cookie,
      body: { approval: second.request },
    })
    expect(again.status).toBe(403)
  })
})

describe("phoneHandler: Google sign-in (#662)", () => {
  const ORIGIN = "https://eido.example.invalid:8443"
  const CLIENT_ID = "test-client.apps.example.invalid"
  const SECRET = ["test", "client", "secret", "662"].join("-")

  beforeEach(() => {
    state.google = {
      db: s.db,
      vault: new InMemoryVault(),
      flows: new GoogleFlows(),
      redirectUri: `${ORIGIN}/api/gate/connect/google/callback`,
      webOrigin: ORIGIN,
      clientIds: { gmail: CLIENT_ID },
      fetch: () => Promise.reject(new Error("no Google in this test")),
    }
    enrol(auth)
  })

  it("prepares with a session and starts only with the passkey's signature", async () => {
    const anonymous = await call("POST", "/admin/connectors/google/prepare", {
      body: { target: "gmail" },
    })
    expect([anonymous.status, code(anonymous)]).toEqual([
      401,
      "unauthenticated",
    ])
    const cookie = await signIn()
    const prepared = validateGateGoogleConnectPrepared(
      (
        await call("POST", "/admin/connectors/google/prepare", {
          cookie,
          body: { target: "gmail" },
        })
      ).body
    )
    if (!prepared.ok) throw new Error("prepare does not match the schema")
    expect(prepared.value.clientSecretStored).toBe(false)
    const started = await call("POST", "/admin/connectors/google/start", {
      cookie,
      body: {
        approval: controlAuthorization(s.db, prepared.value.approval).request,
        target: "gmail",
        clientSecret: SECRET,
      },
    })
    const parsed = validateGateGoogleConnectStarted(started.body)
    if (!parsed.ok) throw new Error("start does not match the schema")
    expect(
      new URL(parsed.value.authorizationUrl).searchParams.get("client_id")
    ).toBe(CLIENT_ID)
  })

  it("refuses a start body that is not a sign-in request", async () => {
    const cookie = await signIn()
    const reply = await call("POST", "/admin/connectors/google/start", {
      cookie,
      body: { target: "gmail" },
    })
    expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
    const target = await call("POST", "/admin/connectors/google/prepare", {
      cookie,
      body: { target: "proton" },
    })
    expect([target.status, code(target)]).toEqual([400, "invalid_request"])
  })

  it("sends the browser back to the connections from the public callback", async () => {
    const reply = await call("GET", "/connect/google/callback?state=unknown")
    expect([reply.status, reply.headers?.["location"]]).toEqual([
      303,
      `${ORIGIN}/?open=connections&error=expired`,
    ])
  })

  it.each([
    ["POST", "/admin/connectors/google/prepare"],
    ["POST", "/admin/connectors/google/start"],
    ["GET", "/connect/google/callback"],
  ])(
    "answers 503 on %s %s when Google is not configured",
    async (method, path) => {
      delete state.google
      const cookie = await signIn()
      const reply = await call(method, path, {
        cookie,
        body: { target: "gmail" },
      })
      expect([reply.status, code(reply)]).toEqual([503, "unavailable"])
    }
  )

  it("includes googleRedirectUri and per-target clientIdConfigured status on GET /connector-settings", async () => {
    const vault = new InMemoryVault()
    await vault.set(
      { connector: "gmail", kind: "refresh_token", client: "write" },
      SECRET
    )
    state.vault = vault
    const cookie = await signIn()
    const reply = await call("GET", "/connector-settings", { cookie })
    expect(reply.status).toBe(200)
    const checked = validateGateConnectorSettings(reply.body)
    if (!checked.ok) throw new Error("settings failed validation")
    expect(checked.value.googleRedirectUri).toBe(
      `${ORIGIN}/api/gate/connect/google/callback`
    )
    expect(checked.value.googleTargets).toEqual({
      gmail: { clientIdConfigured: true, credentialStored: true },
      "gmail-read": { clientIdConfigured: false, credentialStored: false },
      drive: { clientIdConfigured: false, credentialStored: false },
    })
  })

  it("returns the public key on GET /auth/jwt-key without authentication", async () => {
    const reply = await call("GET", "/auth/jwt-key")
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({
      publicKey: getWebSessionPublicKey(s.db),
    })
  })
})

describe("GET /auth/web-session", () => {
  it("invariant: a page can tell that the device behind its cookie was removed", async () => {
    enrol(auth)
    const { webSessionToken } = startSession(s.db, auth.credentialId, at)
    const ask = async (cookie?: string) =>
      (await call("GET", "/auth/web-session", { cookie })).body
    const cookie = `a=1; eido_web_session=${webSessionToken}`
    expect(await ask(cookie)).toEqual({ live: true })
    expect(await ask()).toEqual({ live: false })
    s.db.exec(`UPDATE credentials SET revoked_at = '${START.toISOString()}'`)
    expect(await ask(cookie)).toEqual({ live: false })
  })
})

describe("phoneHandler: passkey recovery key (issue 682)", () => {
  const KEY_SHAPE = /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/
  const DAY = 24 * HOUR
  const notifyRecovery = vi.fn(() => Promise.resolve())

  beforeEach(() => {
    notifyRecovery.mockClear()
    state.push = {
      publicKey: () => Promise.resolve("synthetic-public-key"),
      notifyPending: () => undefined,
      notifyRecovery,
      notifyExecution: () => Promise.resolve(),
      probe: () => Promise.resolve([]),
    }
  })

  function cookiesOf(reply: Reply): string[] {
    const raw = reply.headers?.["set-cookie"]
    return typeof raw === "string" ? [raw] : [...(raw ?? [])]
  }

  async function enrolOnPhone(who: TestAuthenticator): Promise<Reply> {
    const issued = issueEnrolmentCode(s.db, "admin", () => at)
    if (!issued.ok) throw new Error("the code was not issued")
    const options = await call("POST", "/passkey/enroll/options", {
      body: { code: issued.code },
    })
    const parsed = validateGateEnrolOptions(options.body)
    if (!parsed.ok) throw new Error("no enrolment options")
    return call("POST", "/passkey/enroll", {
      body: {
        code: issued.code,
        registration: registration(who, parsed.value.challenge),
      },
    })
  }

  /** The first passkey, with the recovery key the first enrolment returned. */
  async function firstEnrolment() {
    const reply = await enrolOnPhone(auth)
    const parsed = validateGateEnrolled(reply.body)
    if (!parsed.ok || parsed.value.recoveryKey === undefined)
      throw new Error("the first enrolment returned no recovery key")
    const cookie = cookiesOf(reply)[0]?.split(";")[0] ?? ""
    return { reply, recoveryKey: parsed.value.recoveryKey, cookie }
  }

  const start = (recoveryKey: string) =>
    call("POST", "/passkey/recover/start", { body: { recoveryKey } })

  async function completeWith(recoveryKey: string, who: TestAuthenticator) {
    const options = await call("POST", "/passkey/recover/options", {
      body: { recoveryKey },
    })
    if (options.status !== 200) return options
    const parsed = validateGateEnrolOptions(options.body)
    if (!parsed.ok) throw new Error("no recovery options")
    return call("POST", "/passkey/recover/complete", {
      body: {
        recoveryKey,
        registration: registration(who, parsed.value.challenge),
      },
    })
  }

  function credentialCount(): number {
    return Number(
      s.db.prepare("SELECT count(*) AS n FROM credentials").get()?.["n"]
    )
  }

  function actions(): string[] {
    return auditRows(s.db).map((row) => row.action)
  }

  it("returns the key once on the first enrolment, uncacheable, and stores only a salted digest", async () => {
    const { reply, recoveryKey } = await firstEnrolment()
    expect(reply.headers?.["cache-control"]).toBe("no-store")
    expect(recoveryKey).toMatch(KEY_SHAPE)
    const rows = s.db.prepare("SELECT * FROM recovery_keys").all()
    expect(rows).toHaveLength(1)
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual([
      "consumed_at",
      "digest",
      "issued_at",
      "key_id",
      "salt",
      "superseded_at",
    ])
    expect(JSON.stringify(rows)).not.toContain(recoveryKey.replaceAll("-", ""))
    expect(loggedText(s.db)).not.toContain(recoveryKey.replaceAll("-", ""))
    expect(actions()).toContain("recovery_key.issued")
  }, 30_000)

  it("issues no key on a later enrolment", async () => {
    await firstEnrolment()
    const later = await enrolOnPhone(testAuthenticator())
    const parsed = validateGateEnrolled(later.body)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.value.recoveryKey).toBeUndefined()
    expect(
      s.db.prepare("SELECT count(*) AS n FROM recovery_keys").get()?.["n"]
    ).toBe(1)
  }, 30_000)

  it("starts the delay, shows the window on status and schedules the alert", async () => {
    const { recoveryKey } = await firstEnrolment()
    at = new Date(START.getTime() + HOUR)
    const started = await start(recoveryKey)
    expect(started.status).toBe(200)
    const window = validateGateRecoveryWindow(started.body)
    if (!window.ok) throw new Error("the window does not match the schema")
    expect(window.value).toEqual({
      startedAt: "2026-10-19T09:00:00.000Z",
      maturesAt: "2026-10-20T09:00:00.000Z",
      expiresAt: "2026-10-21T09:00:00.000Z",
    })
    expect(notifyRecovery).toHaveBeenCalledTimes(1)
    const status = await call("GET", "/passkey/status")
    expect(status.body).toMatchObject({
      enrolled: true,
      recovery: window.value,
    })
    expect(actions()).toContain("recovery.started")
    at = new Date(START.getTime() + HOUR + 2 * DAY)
    expect((await call("GET", "/passkey/status")).body).not.toHaveProperty(
      "recovery"
    )
  }, 30_000)

  it("refuses a wrong, malformed or already-pending start with one generic reply and no alert", async () => {
    const { recoveryKey } = await firstEnrolment()
    const wrong = "7777-7777-7777-7777-7777-7777-7777-7777"
    for (const guess of [wrong, "short"]) {
      const reply = await start(guess)
      expect([reply.status, code(reply)]).toEqual([403, "verification_failed"])
    }
    expect(notifyRecovery).not.toHaveBeenCalled()
    expect((await start(recoveryKey)).status).toBe(200)
    const again = await start(recoveryKey)
    expect([again.status, code(again)]).toEqual([403, "verification_failed"])
    expect(notifyRecovery).toHaveBeenCalledTimes(1)
    expect(
      s.db.prepare("SELECT count(*) AS n FROM recoveries").get()?.["n"]
    ).toBe(1)
    expect(
      actions().filter((a) => a === "recovery.start_refused")
    ).toHaveLength(3)
    const text = loggedText(s.db)
    for (const form of [wrong, wrong.replaceAll("-", "")]) {
      expect(text).not.toContain(form)
      expect(text).not.toContain(
        createHash("sha256").update(form).digest("hex")
      )
    }
  }, 30_000)

  it("does not wait on the alert, and a failing alert does not fail the start", async () => {
    const { recoveryKey } = await firstEnrolment()
    notifyRecovery.mockRejectedValueOnce(new Error("push service down"))
    expect((await start(recoveryKey)).status).toBe(200)
  }, 30_000)

  it("refuses to complete before maturity and after the window, enrolling nothing", async () => {
    const { recoveryKey } = await firstEnrolment()
    await start(recoveryKey)
    at = new Date(START.getTime() + DAY - 1000)
    const early = await completeWith(recoveryKey, testAuthenticator())
    expect([early.status, code(early)]).toEqual([403, "verification_failed"])
    at = new Date(START.getTime() + 2 * DAY)
    const late = await completeWith(recoveryKey, testAuthenticator())
    expect([late.status, code(late)]).toEqual([403, "verification_failed"])
    expect(credentialCount()).toBe(1)
    expect(
      auditRows(s.db)
        .filter((row) => row.action === "recovery.complete_refused")
        .map((row) => row.detail_hash)
    ).toEqual([
      payloadHash({ outcome: "not_matured" }),
      payloadHash({ outcome: "expired" }),
    ])
  }, 30_000)

  it("refuses to complete a recovery that was never started", async () => {
    const { recoveryKey } = await firstEnrolment()
    at = new Date(START.getTime() + 3 * DAY)
    const reply = await completeWith(recoveryKey, testAuthenticator())
    expect(reply.status).toBe(403)
    expect(credentialCount()).toBe(1)
  }, 30_000)

  it("lets any unrevoked passkey cancel with a signed assertion, replacing the key", async () => {
    const { recoveryKey, cookie } = await firstEnrolment()
    await start(recoveryKey)
    const prepared = await call("POST", "/passkey/recover/cancel/prepare", {
      cookie,
    })
    const ceremony = validateGateRecoveryCancelPrepared(prepared.body)
    if (!ceremony.ok) throw new Error("the ceremony does not match the schema")
    const authorization = controlAuthorization(s.db, ceremony.value)
    const cancelled = await call("POST", "/passkey/recover/cancel", {
      cookie,
      body: { approval: authorization.request },
    })
    expect(cancelled.status).toBe(200)
    expect(cancelled.headers?.["cache-control"]).toBe("no-store")
    const replacement = validateGateRecoveryKey(cancelled.body)
    if (!replacement.ok) throw new Error("no replacement key")
    expect(replacement.value.recoveryKey).not.toBe(recoveryKey)
    expect((await call("GET", "/passkey/status")).body).not.toHaveProperty(
      "recovery"
    )
    at = new Date(START.getTime() + DAY + HOUR)
    const afterwards = await completeWith(recoveryKey, testAuthenticator())
    expect(afterwards.status).toBe(403)
    expect(credentialCount()).toBe(2)
    expect(actions()).toContain("recovery.cancelled")
    expect(loggedText(s.db)).not.toContain(
      replacement.value.recoveryKey.replaceAll("-", "")
    )
  }, 30_000)

  it("lets the replacement key start a fresh recovery after a cancel", async () => {
    const { recoveryKey, cookie } = await firstEnrolment()
    await start(recoveryKey)
    const ceremony = validateGateRecoveryCancelPrepared(
      (await call("POST", "/passkey/recover/cancel/prepare", { cookie })).body
    )
    if (!ceremony.ok) throw new Error("no ceremony")
    const cancelled = await call("POST", "/passkey/recover/cancel", {
      cookie,
      body: { approval: controlAuthorization(s.db, ceremony.value).request },
    })
    const replacement = validateGateRecoveryKey(cancelled.body)
    if (!replacement.ok) throw new Error("no replacement key")
    expect((await start(replacement.value.recoveryKey)).status).toBe(200)
  }, 30_000)

  it("needs a session to prepare or cancel, and a pending recovery to prepare", async () => {
    const { cookie } = await firstEnrolment()
    for (const path of [
      "/passkey/recover/cancel/prepare",
      "/passkey/recover/cancel",
    ]) {
      const reply = await call("POST", path, { body: {} })
      expect([reply.status, code(reply)]).toEqual([401, "unauthenticated"])
    }
    const none = await call("POST", "/passkey/recover/cancel/prepare", {
      cookie,
    })
    expect([none.status, code(none)]).toEqual([404, "not_found"])
  }, 30_000)

  it("cancels nothing without a valid assertion or when no recovery is pending", async () => {
    const { recoveryKey, cookie } = await firstEnrolment()
    await start(recoveryKey)
    const ceremony = validateGateRecoveryCancelPrepared(
      (await call("POST", "/passkey/recover/cancel/prepare", { cookie })).body
    )
    if (!ceremony.ok) throw new Error("no ceremony")
    const request = controlAuthorization(s.db, ceremony.value).request
    if (typeof request !== "object" || request === null)
      throw new Error("no approval")
    const forged = await call("POST", "/passkey/recover/cancel", {
      cookie,
      body: { approval: { ...request, nonce: "A".repeat(43) } },
    })
    expect([forged.status, code(forged)]).toEqual([403, "verification_failed"])
    expect(
      (await call("POST", "/passkey/recover/cancel", { cookie, body: {} }))
        .status
    ).toBe(400)
    expect(
      s.db
        .prepare(
          "SELECT count(*) AS n FROM recoveries WHERE cancelled_at IS NOT NULL"
        )
        .get()?.["n"]
    ).toBe(0)
  }, 30_000)

  it("completes after 24 hours: one new passkey, a session, a replacement key, nothing else touched", async () => {
    const { recoveryKey } = await firstEnrolment()
    const before = {
      connectors: s.db.prepare("SELECT * FROM connectors ORDER BY name").all(),
      original: s.db
        .prepare("SELECT * FROM credentials WHERE credential_id = ?")
        .get(auth.credentialId),
    }
    await start(recoveryKey)
    at = new Date(START.getTime() + DAY)
    const recovered = testAuthenticator()
    const reply = await completeWith(recoveryKey, recovered)
    expect(reply.status).toBe(200)
    expect(reply.headers?.["cache-control"]).toBe("no-store")
    const completed = validateGateRecoveryCompleted(reply.body)
    if (!completed.ok) throw new Error("the reply does not match the schema")
    expect(completed.value.recoveryKey).toMatch(KEY_SHAPE)
    expect(completed.value.recoveryKey).not.toBe(recoveryKey)
    expect(completed.value.expiresAt).toBe("2026-10-20T20:00:00.000Z")
    const cookies = cookiesOf(reply)
    expect(cookies).toHaveLength(2)
    expect(cookies[0]).toMatch(/^eido_gate_session=/)
    expect(cookies[1]).toMatch(/^eido_web_session=/)
    const session = cookies[0]?.split(";")[0] ?? ""
    expect((await call("GET", "/approvals", { cookie: session })).status).toBe(
      200
    )
    expect(credentialCount()).toBe(2)
    expect(
      s.db
        .prepare(
          "SELECT credential_id FROM credentials WHERE credential_id = ?"
        )
        .get(recovered.credentialId)
    ).toBeDefined()
    expect(
      s.db.prepare("SELECT * FROM connectors ORDER BY name").all()
    ).toEqual(before.connectors)
    expect(
      s.db
        .prepare("SELECT * FROM credentials WHERE credential_id = ?")
        .get(auth.credentialId)
    ).toEqual(before.original)
    // The used key is spent and the replacement is the one active key.
    expect((await start(recoveryKey)).status).toBe(403)
    expect((await start(completed.value.recoveryKey)).status).toBe(200)
    expect(actions()).toContain("recovery.completed")
    const text = loggedText(s.db)
    expect(text).not.toContain(recoveryKey.replaceAll("-", ""))
    expect(text).not.toContain(completed.value.recoveryKey.replaceAll("-", ""))
  }, 30_000)

  async function completeWithDevice(
    recoveryKey: string,
    key: TestAuthenticator,
    options: { type?: string } = {}
  ) {
    const reply = await call("POST", "/passkey/recover/options", {
      body: { recoveryKey },
    })
    const parsed = validateGateEnrolOptions(reply.body)
    if (!parsed.ok) throw new Error("no recovery options")
    return call("POST", "/passkey/recover/complete", {
      body: {
        recoveryKey,
        deviceRegistration: deviceRegistration(
          key,
          parsed.value.challenge,
          options
        ),
      },
    })
  }

  it("completes with a device registration: a device credential, a session and a replacement key (#1333)", async () => {
    const { recoveryKey } = await firstEnrolment()
    await start(recoveryKey)
    at = new Date(START.getTime() + DAY)
    const key = testDeviceKey()
    const reply = await completeWithDevice(recoveryKey, key)
    expect(reply.status).toBe(200)
    const completed = validateGateRecoveryCompleted(reply.body)
    if (!completed.ok) throw new Error("the reply does not match the schema")
    expect(completed.value.recoveryKey).not.toBe(recoveryKey)
    const session = cookiesOf(reply)[0]?.split(";")[0] ?? ""
    expect((await call("GET", "/approvals", { cookie: session })).status).toBe(
      200
    )
    expect(
      s.db
        .prepare("SELECT kind FROM credentials WHERE credential_id = ?")
        .get(key.credentialId)?.["kind"]
    ).toBe("device")
    expect((await start(recoveryKey)).status).toBe(403)
    expect(actions()).toContain("recovery.completed")
  }, 30_000)

  it("refuses a device registration that fails its checks with the generic reply, leaving the key usable (#1333)", async () => {
    const { recoveryKey } = await firstEnrolment()
    await start(recoveryKey)
    at = new Date(START.getTime() + DAY)
    // A passkey-typed ceremony is not a device key enrolment.
    const refused = await completeWithDevice(recoveryKey, testDeviceKey(), {
      type: "webauthn.create",
    })
    expect([refused.status, code(refused)]).toEqual([
      403,
      "verification_failed",
    ])
    expect(credentialCount()).toBe(1)
    expect(
      auditRows(s.db)
        .filter((row) => row.action === "recovery.complete_refused")
        .map((row) => row.detail_hash)
    ).toEqual([payloadHash({ outcome: "wrong_type" })])
    expect(
      (await completeWithDevice(recoveryKey, testDeviceKey())).status
    ).toBe(200)
  }, 30_000)

  it("refuses a device completion after the recovery was cancelled (#1333)", async () => {
    const { recoveryKey, cookie } = await firstEnrolment()
    await start(recoveryKey)
    const ceremony = validateGateRecoveryCancelPrepared(
      (await call("POST", "/passkey/recover/cancel/prepare", { cookie })).body
    )
    if (!ceremony.ok) throw new Error("no ceremony")
    const authorization = controlAuthorization(s.db, ceremony.value)
    expect(
      (
        await call("POST", "/passkey/recover/cancel", {
          cookie,
          body: { approval: authorization.request },
        })
      ).status
    ).toBe(200)
    at = new Date(START.getTime() + DAY)
    const reply = await call("POST", "/passkey/recover/options", {
      body: { recoveryKey },
    })
    expect(reply.status).toBe(403)
    const kinds = s.db
      .prepare("SELECT kind FROM credentials")
      .all()
      .map((row) => row["kind"])
    expect(kinds).not.toContain("device")
  }, 30_000)

  it("answers 429 busy to repeated recovery attempts in a minute", async () => {
    for (let i = 0; i < 30; i++) expect((await start("short")).status).toBe(403)
    const refused = await start("short")
    expect([refused.status, code(refused)]).toEqual([429, "busy"])
  })

  it("rejects a malformed body on each public recovery route", async () => {
    for (const path of [
      "/passkey/recover/start",
      "/passkey/recover/options",
      "/passkey/recover/complete",
    ]) {
      const reply = await call("POST", path, { body: { recoveryKey: 1 } })
      expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
    }
  })
})

describe("phoneHandler: APNs token registration (#1176)", () => {
  const TOKEN = "AB".repeat(32)

  function sessionOf(credentialId: string, kind: "device" | "passkey") {
    s.db
      .prepare(
        "INSERT INTO credentials (credential_id, public_key, sign_count, created_at, revoked_at, kind) VALUES (?, 'key', 0, ?, NULL, ?)"
      )
      .run(credentialId, START.toISOString(), kind)
    return `${SESSION_COOKIE}=${startSession(s.db, credentialId, START).token}`
  }

  it("answers 503 while native push is not configured", async () => {
    const cookie = sessionOf("dev-1", "device")
    const reply = await call("POST", "/push/apns", {
      cookie,
      body: { token: TOKEN },
    })
    expect([reply.status, code(reply)]).toEqual([503, "unavailable"])
    expect(apnsTokens(s.db)).toEqual([])
  })

  it("refuses a request without a session, and a passkey session", async () => {
    state.apns = true
    const anonymous = await call("POST", "/push/apns", {
      body: { token: TOKEN },
    })
    expect([anonymous.status, code(anonymous)]).toEqual([
      401,
      "unauthenticated",
    ])
    const passkey = await call("POST", "/push/apns", {
      cookie: sessionOf("pk-1", "passkey"),
      body: { token: TOKEN },
    })
    expect([passkey.status, code(passkey)]).toEqual([403, "forbidden"])
    expect(apnsTokens(s.db)).toEqual([])
  })

  it("refuses a session whose device was revoked", async () => {
    state.apns = true
    const cookie = sessionOf("dev-1", "device")
    s.db
      .prepare("UPDATE credentials SET revoked_at = ? WHERE credential_id = ?")
      .run(START.toISOString(), "dev-1")
    const reply = await call("POST", "/push/apns", {
      cookie,
      body: { token: TOKEN },
    })
    expect([reply.status, code(reply)]).toEqual([401, "unauthenticated"])
    expect(apnsTokens(s.db)).toEqual([])
  })

  it.each([
    [{}],
    [{ token: "not-hex" }],
    [{ token: "ab".repeat(31) }],
    [{ token: "ab".repeat(101) }],
    [{ token: TOKEN, extra: true }],
  ])("rejects the body %j and stores nothing", async (body) => {
    state.apns = true
    const reply = await call("POST", "/push/apns", {
      cookie: sessionOf("dev-1", "device"),
      body,
    })
    expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
    expect(apnsTokens(s.db)).toEqual([])
  })

  it("stores the token lowercased for the device, answers only its id, and keeps one live token per device", async () => {
    state.apns = true
    const cookie = sessionOf("dev-1", "device")
    const first = await call("POST", "/push/apns", {
      cookie,
      body: { token: TOKEN },
    })
    expect(first.status).toBe(201)
    expect(Object.keys(first.body as object)).toEqual(["id"])
    expect(JSON.stringify(first.body)).not.toContain(TOKEN.toLowerCase())
    expect(apnsTokens(s.db).map((t) => [t.credentialId, t.token])).toEqual([
      ["dev-1", TOKEN.toLowerCase()],
    ])
    const replacement = "cd".repeat(32)
    await call("POST", "/push/apns", { cookie, body: { token: replacement } })
    expect(apnsTokens(s.db).map((t) => t.token)).toEqual([replacement])
    expect(loggedText(s.db)).not.toContain(replacement)
  })
})

describe("phoneHandler: APNs token removal (#1199)", () => {
  const OWN = "ab".repeat(32)
  const OTHER = "cd".repeat(32)

  function sessionOf(credentialId: string, kind: "device" | "passkey") {
    s.db
      .prepare(
        "INSERT INTO credentials (credential_id, public_key, sign_count, created_at, revoked_at, kind) VALUES (?, 'key', 0, ?, NULL, ?)"
      )
      .run(credentialId, START.toISOString(), kind)
    return `${SESSION_COOKIE}=${startSession(s.db, credentialId, START).token}`
  }

  /** Two enrolled devices with a token each; the session is the first device's. */
  function twoDevices() {
    const cookie = sessionOf("dev-1", "device")
    sessionOf("dev-2", "device")
    const own = registerApnsToken(s.db, "dev-1", OWN)
    registerApnsToken(s.db, "dev-2", OTHER)
    return { cookie, own }
  }

  const removals = () =>
    auditRows(s.db).filter((row) => row.action === "push.apns_removed")

  it("removes the calling device's token and no other, audited without the token", async () => {
    // Native push is not configured here: a device still signs out of it.
    const { cookie, own } = twoDevices()
    const reply = await call("POST", "/push/apns/remove", { cookie, body: {} })
    expect([reply.status, reply.body]).toEqual([200, { removed: 1 }])
    expect(apnsTokens(s.db).map((t) => [t.credentialId, t.token])).toEqual([
      ["dev-2", OTHER],
    ])
    expect(
      removals().map((row) => [row.actor, row.target, row.detail_hash])
    ).toEqual([
      ["approver", own, payloadHash({ tokenId: own, reason: "unregistered" })],
    ])
    expect(loggedText(s.db)).not.toContain(OWN)
  })

  it("is idempotent: a second removal removes and audits nothing", async () => {
    const { cookie } = twoDevices()
    await call("POST", "/push/apns/remove", { cookie, body: {} })
    const again = await call("POST", "/push/apns/remove", { cookie, body: {} })
    expect([again.status, again.body]).toEqual([200, { removed: 0 }])
    expect(removals()).toHaveLength(1)
    expect(apnsTokens(s.db).map((t) => t.token)).toEqual([OTHER])
  })

  it.each([
    [{ token: OTHER }],
    [{ credentialId: "dev-2" }],
    [{ id: "any" }],
    [[]],
    [null],
  ])(
    "rejects the body %j, so a request cannot name another device's token",
    async (body) => {
      const { cookie } = twoDevices()
      const reply = await call("POST", "/push/apns/remove", { cookie, body })
      expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
      expect(
        apnsTokens(s.db)
          .map((t) => t.token)
          .sort()
      ).toEqual([OWN, OTHER].sort())
      expect(removals()).toEqual([])
    }
  )

  it("refuses a request without a session, and a passkey session", async () => {
    twoDevices()
    const anonymous = await call("POST", "/push/apns/remove", { body: {} })
    expect([anonymous.status, code(anonymous)]).toEqual([
      401,
      "unauthenticated",
    ])
    const passkey = await call("POST", "/push/apns/remove", {
      cookie: sessionOf("pk-1", "passkey"),
      body: {},
    })
    expect([passkey.status, code(passkey)]).toEqual([403, "forbidden"])
    expect(apnsTokens(s.db)).toHaveLength(2)
    expect(removals()).toEqual([])
  })
})
