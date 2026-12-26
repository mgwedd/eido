import type { DatabaseSync } from "node:sqlite"
import type {
  GateAuditAction,
  GateDeviceRegistration,
  GatePasskeyList,
  GateWebAuthnRegistration,
} from "@eido/schemas"
import { removeApnsTokensOfDevice } from "./apns-tokens"
import { append } from "./audit"
import { payloadHash } from "./canonical"
import { consumeEnrolmentCode, endUnusedCodes } from "./enrolment"
import type { ConsumeRefusal } from "./enrolment"
import { newNonce } from "./nonces"
import {
  auditRecoveryCompleted,
  checkRecoveryReady,
  consumeRecovery,
  issueRecoveryKey,
  refuseRecoveryComplete,
} from "./recovery"
import type { RecoveryRefusal } from "./recovery"
import { startSession } from "./sessions"
import type { Clock, WebSessionKeyPair } from "./sessions"
import type { Surface } from "./surface"
import { controlTransaction } from "./control-checkpoint"
import {
  ES256,
  checkCeremony,
  fromBase64url,
  isP256PublicKey,
  parseAuthenticatorData,
  parseClientData,
  sha256,
  verifyAssertionSignature,
} from "./webauthn"
import type {
  CeremonyFailure,
  CredentialKind,
  WebAuthnConfig,
} from "./webauthn"

// Passkey enrolment and revocation. The Mac-side admin surface (the control socket #78 serves)
// revokes by fingerprint alone. The phone listener revokes only under a signed ceremony and never
// the last passkey (`passkey-revoke.ts`, #1229), so a stolen phone session cannot revoke the
// owner's key. Enrolment happens on the admin surface,
// or on the phone with a single-use code the owner issued on the Mac (#202): no session can
// enrol a key without that code. Enrolment uses attestation
// "none": the browser's registration response (clientDataJSON, authenticatorData, and the
// public key as SubjectPublicKeyInfo from getPublicKey()) is checked for the issued challenge,
// the origin and RP id, user presence and verification, and the attested credential id.
// Every call, accepted or refused, is audited with hashes only.

export type { Surface } from "./surface"

/**
 * The browser's registration response: the public key is getPublicKey() (SubjectPublicKeyInfo
 * DER, base64url) and the algorithm getPublicKeyAlgorithm() (a COSE id).
 */
export type Registration = GateWebAuthnRegistration

/**
 * The native app's Secure Enclave key enrolment (ADR 0016): a WebAuthn-shaped envelope with
 * clientData type `eido.device.create`, signed by the new key.
 */
export type DeviceRegistration = GateDeviceRegistration

export type RegistrationRefusal =
  | CeremonyFailure
  | "admin_only"
  | "malformed"
  | "unknown_challenge"
  | "not_attested"
  | "credential_mismatch"
  | "unsupported_algorithm"
  | "credential_exists"
  | "bad_signature"

export type BeginRegistrationResult =
  { ok: true; challenge: string } | { ok: false; code: "admin_only" }

export type RegisterResult =
  { ok: true; credentialId: string } | { ok: false; code: RegistrationRefusal }

export type EnrolResult =
  | {
      ok: true
      credentialId: string
      token: string
      webSessionToken: string
      expiresAt: Date
      /** The owner's recovery key, present only when this enrolment issued the first one. */
      recoveryKey?: string
    }
  | { ok: false; code: RegistrationRefusal | ConsumeRefusal }

export type RecoverResult =
  | {
      ok: true
      credentialId: string
      token: string
      webSessionToken: string
      expiresAt: Date
      /** The replacement for the consumed recovery key. */
      recoveryKey: string
    }
  | { ok: false; code: RegistrationRefusal | RecoveryRefusal }

export type RevokeResult =
  | { ok: true }
  | { ok: false; code: "admin_only" | "unknown_credential" | "already_revoked" }

const hex = (value: string) => sha256(value).toString("hex")

function audit(
  db: DatabaseSync,
  surface: Surface,
  action: GateAuditAction,
  credentialId: string,
  outcome: string
): void {
  append(db, {
    actor: surface === "admin" ? "owner" : "approver",
    action,
    target: "credential",
    detailHash: payloadHash({
      outcome,
      credential_sha256: hex(credentialId),
    }),
  })
}

/** Issues a single-use enrolment challenge (32 random bytes, base64url). Admin surface only. */
export function beginRegistration(
  db: DatabaseSync,
  surface: Surface
): BeginRegistrationResult {
  if (surface !== "admin") {
    audit(db, surface, "credential.register_refused", "", "admin_only")
    return { ok: false, code: "admin_only" }
  }
  return { ok: true, challenge: issueChallenge(db, new Date()) }
}

/** An unused registration challenge older than this is dropped when a new one is issued. */
export const REGISTRATION_CHALLENGE_RETENTION_MS = 60 * 60 * 1000

function issueChallenge(db: DatabaseSync, at: Date): string {
  const challenge = newNonce()
  // The phone enrol options route is public, so every call adds a row; drop the stale ones.
  db.prepare(
    "DELETE FROM registration_challenges WHERE used_at IS NOT NULL OR issued_at <= ?"
  ).run(
    new Date(at.getTime() - REGISTRATION_CHALLENGE_RETENTION_MS).toISOString()
  )
  db.prepare(
    "INSERT INTO registration_challenges (challenge, issued_at, used_at) VALUES (?, ?, NULL)"
  ).run(challenge, at.toISOString())
  return challenge
}

/**
 * Issues a registration challenge for the phone's enrol options route, which has already
 * checked the enrolment code. The code is consumed only when the enrolment itself succeeds.
 */
export function beginPhoneRegistration(db: DatabaseSync, now: Clock): string {
  return issueChallenge(db, now())
}

type Accepted = {
  publicKey: Buffer
  signCount: number
  challenge: string
}

function challengeUnused(db: DatabaseSync, challenge: string): boolean {
  const row = db
    .prepare("SELECT used_at FROM registration_challenges WHERE challenge = ?")
    .get(challenge)
  return row !== undefined && row["used_at"] === null
}

function checkRegistration(
  db: DatabaseSync,
  config: WebAuthnConfig,
  registration: Registration
): { ok: true; accepted: Accepted } | { ok: false; code: RegistrationRefusal } {
  const credentialId = fromBase64url(registration.credentialId)
  const clientDataBytes = fromBase64url(registration.clientDataJSON)
  const authDataBytes = fromBase64url(registration.authenticatorData)
  const publicKey = fromBase64url(registration.publicKey)
  const clientData =
    clientDataBytes === undefined ? undefined : parseClientData(clientDataBytes)
  const authData =
    authDataBytes === undefined
      ? undefined
      : parseAuthenticatorData(authDataBytes)
  if (
    credentialId === undefined ||
    publicKey === undefined ||
    clientData === undefined ||
    authData === undefined
  ) {
    return { ok: false, code: "malformed" }
  }
  if (!challengeUnused(db, clientData.challenge)) {
    return { ok: false, code: "unknown_challenge" }
  }
  const ceremony = checkCeremony(
    config,
    "webauthn.create",
    clientData,
    authData
  )
  if (ceremony !== undefined) return { ok: false, code: ceremony }
  if (authData.attestedCredentialId === undefined) {
    return { ok: false, code: "not_attested" }
  }
  if (!authData.attestedCredentialId.equals(credentialId)) {
    return { ok: false, code: "credential_mismatch" }
  }
  if (
    registration.publicKeyAlgorithm !== ES256 ||
    !isP256PublicKey(publicKey)
  ) {
    return { ok: false, code: "unsupported_algorithm" }
  }
  return {
    ok: true,
    accepted: {
      publicKey,
      signCount: authData.signCount,
      challenge: clientData.challenge,
    },
  }
}

/**
 * Enrols a passkey from a verified registration response. Admin surface only. The challenge is
 * consumed in the same transaction that stores the credential. A credential id that was ever
 * enrolled, including a revoked one, cannot be enrolled again.
 */
export function registerCredential(
  db: DatabaseSync,
  config: WebAuthnConfig,
  surface: Surface,
  registration: Registration
): RegisterResult {
  const refuse = (code: RegistrationRefusal): RegisterResult => {
    audit(
      db,
      surface,
      "credential.register_refused",
      registration.credentialId,
      code
    )
    return { ok: false, code }
  }
  if (surface !== "admin") return refuse("admin_only")
  const checked = checkRegistration(db, config, registration)
  if (!checked.ok) return refuse(checked.code)
  const { accepted } = checked
  return controlTransaction(db, "roster", () => {
    const at = new Date()
    const claimed = claimChallenge(db, registration, accepted, at)
    if (claimed !== undefined) return refuse(claimed)
    return storeCredential(db, surface, registration, accepted, at)
  })
}

/**
 * In the caller's transaction: refuses a credential id that was ever enrolled, revoked ones
 * included, and consumes the challenge. Undefined when the enrolment may go ahead.
 */
function claimChallenge(
  db: DatabaseSync,
  registration: { credentialId: string },
  accepted: Accepted,
  at: Date
): RegistrationRefusal | undefined {
  const exists = db
    .prepare("SELECT 1 FROM credentials WHERE credential_id = ?")
    .get(registration.credentialId)
  if (exists !== undefined) return "credential_exists"
  const used = db
    .prepare(
      "UPDATE registration_challenges SET used_at = ? WHERE challenge = ? AND used_at IS NULL"
    )
    .run(at.toISOString(), accepted.challenge)
  return Number(used.changes) === 1 ? undefined : "unknown_challenge"
}

function storeCredential(
  db: DatabaseSync,
  surface: Surface,
  registration: { credentialId: string },
  accepted: Accepted,
  at: Date,
  kind: CredentialKind = "passkey"
): { ok: true; credentialId: string } {
  db.prepare(
    "INSERT INTO credentials (credential_id, public_key, sign_count, created_at, revoked_at, kind) VALUES (?, ?, ?, ?, NULL, ?)"
  ).run(
    registration.credentialId,
    accepted.publicKey.toString("base64url"),
    accepted.signCount,
    at.toISOString(),
    kind
  )
  audit(
    db,
    surface,
    "credential.registered",
    registration.credentialId,
    "registered"
  )
  return { ok: true, credentialId: registration.credentialId }
}

/**
 * Enrols a passkey from the phone with a Mac-issued enrolment code (#202), and signs the phone
 * in. In one transaction: the challenge and the code are consumed, the credential is stored and
 * a session starts. A registration that fails its checks leaves the code unused; a refused code
 * is audited by the code check and stores nothing. Earlier credentials, revoked ones included,
 * are untouched.
 */
export function enrolWithCode(
  db: DatabaseSync,
  config: WebAuthnConfig,
  code: string,
  registration: Registration,
  now: Clock,
  keys?: WebSessionKeyPair
): EnrolResult {
  const refuse = (refusal: RegistrationRefusal): EnrolResult => {
    audit(
      db,
      "phone",
      "credential.register_refused",
      registration.credentialId,
      refusal
    )
    return { ok: false, code: refusal }
  }
  const checked = checkRegistration(db, config, registration)
  if (!checked.ok) return refuse(checked.code)
  return enrol(
    db,
    code,
    registration.credentialId,
    checked.accepted,
    "passkey",
    refuse,
    now,
    keys
  )
}

/**
 * In one transaction: consumes the challenge and the code, stores the credential, starts a session
 * and, for the first credential, issues the recovery key.
 */
function enrol(
  db: DatabaseSync,
  code: string,
  credentialId: string,
  accepted: Accepted,
  kind: CredentialKind,
  refuse: (refusal: RegistrationRefusal) => EnrolResult,
  now: Clock,
  keys: WebSessionKeyPair | undefined
): EnrolResult {
  const at = now()
  return controlTransaction(db, "roster", (): EnrolResult => {
    const claimed = claimChallenge(db, { credentialId }, accepted, at)
    if (claimed !== undefined) return refuse(claimed)
    const consumed = consumeEnrolmentCode(db, "phone", code, () => at)
    if (!consumed.ok) return consumed
    // The first credential is the moment the owner gets a recovery key; later ones get none.
    const first =
      db.prepare("SELECT 1 FROM credentials LIMIT 1").get() === undefined
    storeCredential(db, "phone", { credentialId }, accepted, at, kind)
    const session = startSession(db, credentialId, at, keys)
    const recoveryKey = first ? issueRecoveryKey(db, now) : undefined
    return {
      ok: true,
      credentialId,
      ...session,
      ...(recoveryKey === undefined ? {} : { recoveryKey }),
    }
  })
}

function checkDeviceRegistration(
  db: DatabaseSync,
  config: WebAuthnConfig,
  registration: DeviceRegistration
): { ok: true; accepted: Accepted } | { ok: false; code: RegistrationRefusal } {
  const clientDataBytes = fromBase64url(registration.clientDataJSON)
  const authDataBytes = fromBase64url(registration.authenticatorData)
  const publicKey = fromBase64url(registration.publicKey)
  const signature = fromBase64url(registration.signature)
  const clientData =
    clientDataBytes === undefined ? undefined : parseClientData(clientDataBytes)
  const authData =
    authDataBytes === undefined
      ? undefined
      : parseAuthenticatorData(authDataBytes)
  if (
    clientDataBytes === undefined ||
    authDataBytes === undefined ||
    publicKey === undefined ||
    signature === undefined ||
    clientData === undefined ||
    authData === undefined
  ) {
    return { ok: false, code: "malformed" }
  }
  if (!challengeUnused(db, clientData.challenge)) {
    return { ok: false, code: "unknown_challenge" }
  }
  const ceremony = checkCeremony(
    config,
    "eido.device.create",
    clientData,
    authData
  )
  if (ceremony !== undefined) return { ok: false, code: ceremony }
  if (!isP256PublicKey(publicKey)) {
    return { ok: false, code: "unsupported_algorithm" }
  }
  // The id is the key's own fingerprint, so it cannot name another key.
  if (sha256(publicKey).toString("base64url") !== registration.credentialId) {
    return { ok: false, code: "credential_mismatch" }
  }
  // Proof of possession: the envelope is signed by the key being enrolled.
  if (
    !verifyAssertionSignature(
      publicKey,
      authDataBytes,
      clientDataBytes,
      signature
    )
  ) {
    return { ok: false, code: "bad_signature" }
  }
  return {
    ok: true,
    accepted: {
      publicKey,
      signCount: authData.signCount,
      challenge: clientData.challenge,
    },
  }
}

/**
 * Enrols the native app's Secure Enclave device key (ADR 0016) with a Mac-issued enrolment code,
 * and signs the app in: the same code, challenge, transaction and recovery-key rules as
 * `enrolWithCode`, for a credential of kind `device`. Its later assertions must carry clientData
 * type `eido.device.login` to sign in or step up, and `eido.device.get` to approve.
 */
export function enrolDeviceWithCode(
  db: DatabaseSync,
  config: WebAuthnConfig,
  code: string,
  registration: DeviceRegistration,
  now: Clock,
  keys?: WebSessionKeyPair
): EnrolResult {
  const refuse = (refusal: RegistrationRefusal): EnrolResult => {
    audit(
      db,
      "phone",
      "credential.register_refused",
      registration.credentialId,
      refusal
    )
    return { ok: false, code: refusal }
  }
  const checked = checkDeviceRegistration(db, config, registration)
  if (!checked.ok) return refuse(checked.code)
  return enrol(
    db,
    code,
    registration.credentialId,
    checked.accepted,
    "device",
    refuse,
    now,
    keys
  )
}

/**
 * Completes a matured recovery (issue 682): enrols one new passkey from the phone with the owner's
 * recovery key and signs the phone in. In one transaction the challenge and the key are consumed,
 * the credential is stored, a session starts and a replacement key is issued. Nothing else
 * changes: earlier credentials, connectors and policy are untouched. A refusal is audited with
 * its outcome only and leaves the key and the recovery as they were.
 */
export function recoverWithKey(
  db: DatabaseSync,
  config: WebAuthnConfig,
  recoveryKey: string,
  registration: Registration,
  now: Clock,
  keys?: WebSessionKeyPair
): RecoverResult {
  return recover(
    db,
    recoveryKey,
    registration.credentialId,
    "passkey",
    () => checkRegistration(db, config, registration),
    now,
    keys
  )
}

/**
 * Completes a matured recovery for the native app (ADR 0016, issue 1333): the same key, challenge,
 * transaction and replacement-key rules as `recoverWithKey`, for a Secure Enclave device key that
 * is stored as a credential of kind `device`.
 */
export function recoverDeviceWithKey(
  db: DatabaseSync,
  config: WebAuthnConfig,
  recoveryKey: string,
  registration: DeviceRegistration,
  now: Clock,
  keys?: WebSessionKeyPair
): RecoverResult {
  return recover(
    db,
    recoveryKey,
    registration.credentialId,
    "device",
    () => checkDeviceRegistration(db, config, registration),
    now,
    keys
  )
}

/**
 * The shared recovery completion: the key must be ready before the registration is checked, and
 * in one transaction the challenge and the key are consumed, the credential is stored with
 * `kind`, a session starts and a replacement key is issued.
 */
function recover(
  db: DatabaseSync,
  recoveryKey: string,
  credentialId: string,
  kind: CredentialKind,
  check: () =>
    { ok: true; accepted: Accepted } | { ok: false; code: RegistrationRefusal },
  now: Clock,
  keys: WebSessionKeyPair | undefined
): RecoverResult {
  const ready = checkRecoveryReady(db, recoveryKey, now)
  if (!ready.ok) return ready
  const refuse = (code: RegistrationRefusal): RecoverResult => {
    refuseRecoveryComplete(db, code)
    return { ok: false, code }
  }
  const checked = check()
  if (!checked.ok) return refuse(checked.code)
  const { accepted } = checked
  const at = now()
  return controlTransaction(db, "roster", (): RecoverResult => {
    const claimed = claimChallenge(db, { credentialId }, accepted, at)
    if (claimed !== undefined) return refuse(claimed)
    const consumed = consumeRecovery(db, ready.keyId, at)
    if (!consumed.ok) return consumed
    storeCredential(db, "phone", { credentialId }, accepted, at, kind)
    const session = startSession(db, credentialId, at, keys)
    auditRecoveryCompleted(
      db,
      ready.keyId,
      consumed.recoveryId,
      hex(credentialId)
    )
    return {
      ok: true,
      credentialId,
      ...session,
      recoveryKey: issueRecoveryKey(db, now),
    }
  })
}

/**
 * Every enrolled passkey, revoked ones included. Credential ids are given as SHA-256
 * fingerprints; public keys and sign counters stay inside the gate. `current` marks the
 * passkey with id `currentCredentialId`: the one that opened the caller's session (#420).
 */
export function listPasskeys(
  db: DatabaseSync,
  currentCredentialId?: string
): GatePasskeyList["passkeys"] {
  return db
    .prepare(
      "SELECT credential_id, created_at, revoked_at, kind FROM credentials ORDER BY created_at, credential_id"
    )
    .all()
    .map((row) => {
      const credentialId = String(row["credential_id"])
      return {
        fingerprint: hex(credentialId),
        createdAt: String(row["created_at"]),
        revokedAt:
          typeof row["revoked_at"] === "string" ? row["revoked_at"] : null,
        current: credentialId === currentCredentialId,
        kind: row["kind"] === "device" ? "device" : "passkey",
      }
    })
}

/**
 * Revokes the passkey whose credential id has this SHA-256 fingerprint (#419), the form the
 * owner sees in the app and in `pnpm --filter @eido/gate passkeys`. Admin surface only.
 */
export function revokeByFingerprint(
  db: DatabaseSync,
  surface: Surface,
  fingerprint: string
): RevokeResult {
  // Without a credential id to hash, a refusal's audit row hashes the fingerprint given instead.
  const refuse = (code: "admin_only" | "unknown_credential"): RevokeResult => {
    audit(db, surface, "credential.revoke_refused", fingerprint, code)
    return { ok: false, code }
  }
  // The surface is checked first, so a phone cannot probe which fingerprints exist.
  if (surface !== "admin") return refuse("admin_only")
  const match = db
    .prepare("SELECT credential_id FROM credentials")
    .all()
    .map((row) => String(row["credential_id"]))
    .find((id) => hex(id) === fingerprint)
  if (match === undefined) return refuse("unknown_credential")
  return revokeCredential(db, surface, match)
}

/** Revokes a passkey, so no later assertion from it verifies. Admin surface only. */
export function revokeCredential(
  db: DatabaseSync,
  surface: Surface,
  credentialId: string
): RevokeResult {
  return controlTransaction(db, "roster", () => {
    const refuse = (
      code: Extract<RevokeResult, { ok: false }>["code"]
    ): RevokeResult => {
      audit(db, surface, "credential.revoke_refused", credentialId, code)
      return { ok: false, code }
    }
    if (surface !== "admin") return refuse("admin_only")
    const row = db
      .prepare("SELECT revoked_at FROM credentials WHERE credential_id = ?")
      .get(credentialId)
    if (row === undefined) return refuse("unknown_credential")
    if (row["revoked_at"] !== null) return refuse("already_revoked")
    db.prepare(
      "UPDATE credentials SET revoked_at = ? WHERE credential_id = ?"
    ).run(new Date().toISOString(), credentialId)
    endUnusedCodes(db, new Date())
    audit(db, surface, "credential.revoked", credentialId, "revoked")
    removeApnsTokensOfDevice(db, credentialId)
    return { ok: true }
  })
}
