import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { checkApproval, issueNonce, verifyApproval } from "./approvals"
import type { ApprovalRequest } from "./approvals"
import {
  getPinnedManifest,
  pinManifest,
  prepareManifestPin,
} from "./connectors"
import type { PreparedControlApproval } from "./control-approvals"
import {
  ControlStateError,
  MemoryControlStore,
  attachControlCheckpoint,
  parseControlRecord,
} from "./control-checkpoint"
import { openControlDb } from "./control-db"
import {
  beginPhoneRegistration,
  enrolDeviceWithCode,
  listPasskeys,
  revokeByFingerprint,
} from "./credentials"
import { issueEnrolmentCode } from "./enrolment"
import { propose } from "./intents"
import { beginLogin, login, sessionExpiry, stepUp } from "./sessions"
import type { Elevations } from "./sessions"
import {
  MAIL_OPS,
  WEBAUTHN,
  assertion,
  auditRows,
  deviceAssertion,
  deviceLogin,
  deviceChallenge,
  deviceRegistration,
  manifest,
  sample,
  setup,
  testAuthenticator,
  testDeviceKey,
} from "./test-fixtures"
import type { Setup, TestAuthenticator } from "./test-fixtures"

// ADR 0016: the native app's Secure Enclave device key, faked here by a node:crypto P-256 key
// that builds the envelope byte for byte the way the app does.

const T0 = new Date("2026-11-01T08:00:00.000Z")
const at = () => T0

let current: Setup | undefined
const cleanups: (() => void)[] = []
afterEach(() => {
  current?.cleanup()
  current = undefined
  // Last in, first out: a database closes before its directory is removed (Windows refuses
  // to remove an open file).
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function db(): DatabaseSync {
  current = setup()
  return current.db
}

function code(control: DatabaseSync): string {
  const issued = issueEnrolmentCode(control, "admin", at)
  if (!issued.ok) throw new Error("no code")
  return issued.code
}

const fingerprint = (id: string) =>
  createHash("sha256").update(id).digest("hex")

/** Enrols a device key through the phone path and returns its session token. */
function enrolDevice(control: DatabaseSync, key = testDeviceKey()) {
  const result = enrolDeviceWithCode(
    control,
    WEBAUTHN,
    code(control),
    deviceRegistration(key, beginPhoneRegistration(control, at)),
    at
  )
  if (!result.ok) throw new Error(`enrolment refused: ${result.code}`)
  return { key, token: result.token, recoveryKey: result.recoveryKey }
}

function pendingSend(control: DatabaseSync): string {
  if (current === undefined) throw new Error("no setup")
  const result = propose(control, current.policy, {
    intent: sample("email.send"),
    origin: "reactive",
  })
  if (!result.ok || result.state !== "pending") {
    throw new Error("fixture send did not land pending")
  }
  return result.intentId
}

/** The approval request the app posts after signing the card with its device key. */
function signedApproval(
  control: DatabaseSync,
  intentId: string,
  sign: (challenge: string) => ApprovalRequest["assertion"]
): ApprovalRequest {
  const prepared = issueNonce(control, intentId)
  if (!prepared.ok) throw new Error(`prepare refused: ${prepared.code}`)
  return {
    intentId,
    nonce: prepared.nonce,
    assertion: sign(
      deviceChallenge(prepared.payloadHash, intentId, prepared.nonce)
    ),
  }
}

/** The control challenge as the app builds it, written here without the gate's code. */
function controlChallenge(prepared: PreparedControlApproval): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "eido.control.v1",
        prepared.purpose,
        prepared.target,
        prepared.id,
        prepared.payloadHash,
        prepared.nonce,
      ])
    )
    .digest("base64url")
}

describe("enrolDeviceWithCode", () => {
  it("stores a device credential, consumes the code, starts a session and issues the first recovery key", () => {
    const control = db()
    const { key, token, recoveryKey } = enrolDevice(control)
    expect(
      control
        .prepare("SELECT credential_id, kind FROM credentials")
        .all()
        .map((row) => ({ ...row }))
    ).toEqual([{ credential_id: key.credentialId, kind: "device" }])
    expect(sessionExpiry(control, token, at)?.toISOString()).toBe(
      "2026-11-01T20:00:00.000Z"
    )
    expect(recoveryKey).toMatch(
      /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/
    )
    expect(listPasskeys(control, key.credentialId)).toEqual([
      {
        fingerprint: fingerprint(key.credentialId),
        createdAt: T0.toISOString(),
        revokedAt: null,
        current: true,
        kind: "device",
      },
    ])
  })

  it.each([
    [
      "signed by another key",
      (key: TestAuthenticator, challenge: string) => ({
        ...deviceRegistration(testDeviceKey(), challenge),
        credentialId: key.credentialId,
        publicKey: key.publicKey,
      }),
      "bad_signature",
    ],
    [
      "whose id is not its key's fingerprint",
      (key: TestAuthenticator, challenge: string) => ({
        ...deviceRegistration(key, challenge),
        credentialId: testDeviceKey().credentialId,
      }),
      "credential_mismatch",
    ],
    [
      "typed as a passkey registration",
      (key: TestAuthenticator, challenge: string) =>
        deviceRegistration(key, challenge, { type: "webauthn.create" }),
      "wrong_type",
    ],
    [
      "without user verification",
      (key: TestAuthenticator, challenge: string) =>
        deviceRegistration(key, challenge, { flags: 0x01 }),
      "user_not_verified",
    ],
    [
      "from another origin",
      (key: TestAuthenticator, challenge: string) =>
        deviceRegistration(key, challenge, {
          origin: "https://evil.example.invalid",
        }),
      "wrong_origin",
    ],
    [
      "over a challenge the gate never issued",
      (key: TestAuthenticator) => deviceRegistration(key, "A".repeat(43)),
      "unknown_challenge",
    ],
    [
      "with a key that is not P-256",
      (key: TestAuthenticator, challenge: string) => ({
        ...deviceRegistration(key, challenge),
        publicKey: Buffer.from("not a key").toString("base64url"),
      }),
      "unsupported_algorithm",
    ],
    [
      "with a field that is not base64url",
      (key: TestAuthenticator, challenge: string) => ({
        ...deviceRegistration(key, challenge),
        signature: "not base64url!",
      }),
      "malformed",
    ],
  ])("refuses an envelope %s and keeps the code", (_name, build, refusal) => {
    const control = db()
    const enrolmentCode = code(control)
    const key = testDeviceKey()
    const result = enrolDeviceWithCode(
      control,
      WEBAUTHN,
      enrolmentCode,
      build(key, beginPhoneRegistration(control, at)),
      at
    )
    expect(result).toEqual({ ok: false, code: refusal })
    expect(control.prepare("SELECT 1 FROM credentials").all()).toEqual([])
    expect(
      auditRows(control).filter(
        (row) => row.action === "credential.register_refused"
      )
    ).toHaveLength(1)
    // The code was not spent: the same key enrols with it on a fresh challenge.
    const retry = enrolDeviceWithCode(
      control,
      WEBAUTHN,
      enrolmentCode,
      deviceRegistration(key, beginPhoneRegistration(control, at)),
      at
    )
    expect(retry.ok).toBe(true)
  })

  it("refuses a replayed enrolment envelope, so its challenge enrols once", () => {
    const control = db()
    const key = testDeviceKey()
    const envelope = deviceRegistration(
      key,
      beginPhoneRegistration(control, at)
    )
    const first = enrolDeviceWithCode(
      control,
      WEBAUTHN,
      code(control),
      envelope,
      at
    )
    expect(first.ok).toBe(true)
    const replay = enrolDeviceWithCode(
      control,
      WEBAUTHN,
      code(control),
      envelope,
      at
    )
    expect(replay).toEqual({ ok: false, code: "unknown_challenge" })
  })

  it("refuses an unknown code and stores nothing", () => {
    const control = db()
    code(control)
    const result = enrolDeviceWithCode(
      control,
      WEBAUTHN,
      "ABCD-EFGH-JKMN-PQRS",
      deviceRegistration(testDeviceKey(), beginPhoneRegistration(control, at)),
      at
    )
    expect(result).toEqual({ ok: false, code: "unknown" })
    expect(control.prepare("SELECT 1 FROM credentials").all()).toEqual([])
  })
})

describe("a device key signs an approval", () => {
  it("accepts its eido.device.get assertion and refuses the same request replayed", () => {
    const control = db()
    const { key } = enrolDevice(control)
    const id = pendingSend(control)
    const request = signedApproval(control, id, (c) => deviceAssertion(key, c))
    expect(verifyApproval(control, WEBAUTHN, request)).toEqual({
      ok: true,
      intentId: id,
      state: "approved",
      nudge: false,
    })
    expect(checkApproval(control, WEBAUTHN, request)).toEqual({
      ok: false,
      reason: "nonce_used",
    })
    expect(verifyApproval(control, WEBAUTHN, request).ok).toBe(false)
  })

  it.each([
    [
      "signed by another key",
      (key: TestAuthenticator, c: string) => ({
        ...deviceAssertion(testDeviceKey(), c),
        credentialId: key.credentialId,
      }),
      "bad_signature",
    ],
    [
      "typed as a passkey assertion",
      (key: TestAuthenticator, c: string) => assertion(key, c),
      "wrong_type",
    ],
    [
      "typed as a login",
      (key: TestAuthenticator, c: string) => deviceLogin(key, c),
      "wrong_type",
    ],
    [
      "without user verification",
      (key: TestAuthenticator, c: string) =>
        deviceAssertion(key, c, { flags: 0x01 }),
      "user_not_verified",
    ],
    [
      "over another challenge",
      (key: TestAuthenticator) => deviceAssertion(key, "A".repeat(43)),
      "approval_mismatch",
    ],
  ])(
    "refuses an assertion %s and does not approve the intent",
    (_name, sign, reason) => {
      const control = db()
      const { key } = enrolDevice(control)
      const id = pendingSend(control)
      const request = signedApproval(control, id, (c) => sign(key, c))
      expect(checkApproval(control, WEBAUTHN, request)).toEqual({
        ok: false,
        reason,
      })
      expect(verifyApproval(control, WEBAUTHN, request).ok).toBe(false)
      expect(
        control.prepare("SELECT state FROM intents WHERE id = ?").get(id)?.[
          "state"
        ]
      ).not.toBe("approved")
    }
  )

  it("refuses a device-typed assertion from a passkey", () => {
    const control = db()
    const passkey = testAuthenticator()
    control
      .prepare(
        "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
      )
      .run(passkey.credentialId, passkey.publicKey, T0.toISOString())
    const id = pendingSend(control)
    const request = signedApproval(control, id, (c) =>
      deviceAssertion(passkey, c)
    )
    expect(checkApproval(control, WEBAUTHN, request)).toEqual({
      ok: false,
      reason: "wrong_type",
    })
  })
})

describe("a device key signs in", () => {
  it("logs in with its assertion once; the same assertion replayed is refused", () => {
    const control = db()
    const { key } = enrolDevice(control)
    const { challenge } = beginLogin(control, at)
    const signed = deviceLogin(key, challenge)
    const first = login(control, WEBAUTHN, signed, at)
    expect(first.ok).toBe(true)
    expect(login(control, WEBAUTHN, signed, at)).toEqual({
      ok: false,
      reason: "unknown_challenge",
    })
  })

  it("refuses an approval-typed assertion at login and at step-up", () => {
    const control = db()
    const { key, token } = enrolDevice(control)
    const { challenge } = beginLogin(control, at)
    const signed = deviceAssertion(key, challenge)
    expect(login(control, WEBAUTHN, signed, at)).toEqual({
      ok: false,
      reason: "wrong_type",
    })
    const elevations: Elevations = new Map()
    expect(stepUp(control, WEBAUTHN, elevations, token, signed, at)).toEqual({
      ok: false,
      reason: "wrong_type",
    })
    expect(elevations.size).toBe(0)
  })

  it("steps up with its login-typed assertion", () => {
    const control = db()
    const { key, token } = enrolDevice(control)
    const { challenge } = beginLogin(control, at)
    expect(
      stepUp(
        control,
        WEBAUTHN,
        new Map(),
        token,
        deviceLogin(key, challenge),
        at
      ).ok
    ).toBe(true)
  })

  it("refuses a passkey-typed login assertion from a device key", () => {
    const control = db()
    const { key } = enrolDevice(control)
    const { challenge } = beginLogin(control, at)
    expect(login(control, WEBAUTHN, assertion(key, challenge), at)).toEqual({
      ok: false,
      reason: "wrong_type",
    })
  })
})

describe("revoking a device key", () => {
  it("ends its session and refuses its next approval at once", () => {
    const control = db()
    const { key, token } = enrolDevice(control)
    const id = pendingSend(control)
    const request = signedApproval(control, id, (c) => deviceAssertion(key, c))
    expect(sessionExpiry(control, token, at)).toBeDefined()

    expect(
      revokeByFingerprint(control, "admin", fingerprint(key.credentialId))
    ).toEqual({ ok: true })

    expect(sessionExpiry(control, token, at)).toBeUndefined()
    expect(checkApproval(control, WEBAUTHN, request)).toEqual({
      ok: false,
      reason: "revoked_credential",
    })
    expect(verifyApproval(control, WEBAUTHN, request).ok).toBe(false)
    const { challenge } = beginLogin(control, at)
    expect(login(control, WEBAUTHN, deviceLogin(key, challenge), at)).toEqual({
      ok: false,
      reason: "revoked_credential",
    })
    expect(listPasskeys(control)[0]?.revokedAt).not.toBeNull()
  })

  it("is refused from the phone surface", () => {
    const control = db()
    const { key, token } = enrolDevice(control)
    expect(
      revokeByFingerprint(control, "phone", fingerprint(key.credentialId))
    ).toEqual({ ok: false, code: "admin_only" })
    expect(sessionExpiry(control, token, at)).toBeDefined()
  })
})

describe("a device key signs a control change under the checkpoint", () => {
  function started(dir: string, store: MemoryControlStore) {
    const control = openControlDb(join(dir, "eido-control.db"))
    const guard = attachControlCheckpoint(control, { store })
    cleanups.push(() => {
      guard.close()
      if (control.isOpen) control.close()
    })
    return { control, guard }
  }

  function denial(work: () => unknown): string | undefined {
    try {
      work()
    } catch (error) {
      return error instanceof ControlStateError ? error.reason : "other-error"
    }
    return undefined
  }

  it("pins with a device signature made to approve, records the key's kind, and detects a kind flipped in the database", () => {
    const dir = mkdtempSync(join(tmpdir(), "eido-device-key-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const store = new MemoryControlStore()
    const first = started(dir, store)
    const { key } = enrolDevice(first.control)
    const mail = manifest("mail", MAIL_OPS)
    const prepared = prepareManifestPin(first.control, mail)
    for (const typed of [assertion, deviceLogin]) {
      expect(() =>
        pinManifest(first.control, mail, "owner", {
          config: WEBAUTHN,
          request: {
            id: prepared.id,
            nonce: prepared.nonce,
            assertion: typed(key, controlChallenge(prepared)),
          },
        })
      ).toThrow("control approval refused")
    }
    pinManifest(first.control, mail, "owner", {
      config: WEBAUTHN,
      request: {
        id: prepared.id,
        nonce: prepared.nonce,
        assertion: deviceAssertion(key, controlChallenge(prepared)),
      },
    })
    expect(getPinnedManifest(first.control, "mail")?.name).toBe("mail")
    expect(parseControlRecord(store.value ?? "")?.roster).toEqual([
      {
        credentialId: key.credentialId,
        publicKey: key.publicKey,
        revoked: false,
        kind: "device",
      },
    ])
    first.guard.close()
    first.control.close()

    // A restart re-verifies the stored device assertion against the roster.
    const restarted = started(dir, store)
    expect(denial(() => getPinnedManifest(restarted.control, "mail"))).toBe(
      undefined
    )
    restarted.control
      .prepare(
        "UPDATE credentials SET kind = 'passkey' WHERE credential_id = ?"
      )
      .run(key.credentialId)
    expect(denial(() => getPinnedManifest(restarted.control, "mail"))).toBe(
      "control_state_mismatch"
    )
  }, 30_000)

  it("refuses a stored record whose roster entry has a kind other than device", () => {
    const store = new MemoryControlStore()
    const dir = mkdtempSync(join(tmpdir(), "eido-device-key-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const { control } = started(dir, store)
    enrolDevice(control)
    const raw = store.value ?? ""
    expect(raw).toContain('"kind":"device"')
    expect(parseControlRecord(raw)).toBeDefined()
    expect(
      parseControlRecord(raw.replace('"kind":"device"', '"kind":"other"'))
    ).toBeUndefined()
  })
})
