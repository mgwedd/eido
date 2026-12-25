import { requireControlState } from "./control-checkpoint"
import type { DatabaseSync } from "node:sqlite"
import type {
  GateDecisionRequest,
  GateRejectReason,
  GateTapDecisionRequest,
  GateTapRequest,
} from "@eido/schemas"
import { append } from "./audit"
import { hashCanonicalString, payloadHash } from "./canonical"
import { tappedAlone, confirmRow } from "./decisions/places"
import {
  confirmOf,
  decidePending,
  expireAgain,
  expireClosed,
  expireLapsed,
} from "./intents"
import { issueCurrentNonce } from "./nonces"
import { atomically } from "./transaction"
import {
  approvalChallenge,
  assertionType,
  checkCeremony,
  fromBase64url,
  parseAuthenticatorData,
  parseClientData,
  sha256,
  verifyAssertionSignature,
} from "./webauthn"
import type { CeremonyFailure, WebAuthnConfig } from "./webauthn"

// The approval verifier (#15): the one door from pending to approved. The device signs a WebAuthn
// assertion over a challenge built from the payload hash, the intent id and the intent's current
// nonce; the gate recomputes the hash from the stored canonical payload, rebuilds the challenge
// and checks the assertion, then decides the intent in one transaction whose conditional updates
// let only one of two concurrent verifiers win. Audit rows carry ids and hashes only: never a
// signature, a nonce or a payload body.

export type ApprovalAssertion = Extract<
  GateDecisionRequest,
  { decision: "approved"; nonce: string }
>["assertion"]

export type ApprovalRequest = {
  intentId: string
  /** The nonce the assertion was signed over, as returned by issueNonce. */
  nonce: string
  assertion: ApprovalAssertion
}

/** Why an approval was refused. Recorded in the audit action; the caller only sees a generic error. */
export type RefusalReason =
  | CeremonyFailure
  | "unknown_intent"
  | "unknown_nonce"
  | "foreign_nonce"
  | "nonce_used"
  | "not_pending"
  | "stale_nonce"
  | "malformed"
  | "unknown_credential"
  | "revoked_credential"
  | "bad_signature"
  | "sign_count"
  | "approval_mismatch"
  | "closed"
  | "already_again"
  | "lapsed"
  | "lost_race"

export type ApprovalResult =
  | { ok: true; intentId: string; state: "approved"; nudge: boolean }
  | { ok: false; error: "approval_refused" }

export type PreparedApproval =
  | {
      ok: true
      intentId: string
      /** The stored canonical payload, RFC 8785 JSON text. */
      payload: string
      /** SHA-256 of `payload`, recomputed now. */
      payloadHash: string
      nonce: string
    }
  | { ok: false; code: "not_found" | "not_pending" }

export type RejectResult =
  | { ok: true; intentId: string; state: "rejected" }
  | { ok: false; code: "not_found" | "not_pending" }

type IntentRow = {
  id: string
  state: string
  payloadJson: string
  payloadHash: string
  currentNonce: string | null
}

function intentRow(db: DatabaseSync, id: string): IntentRow | undefined {
  const row = db
    .prepare(
      "SELECT id, state, payload_json, payload_hash, current_nonce FROM intents WHERE id = ?"
    )
    .get(id)
  if (row === undefined) return undefined
  const current = row["current_nonce"]
  return {
    id: String(row["id"]),
    state: String(row["state"]),
    payloadJson: String(row["payload_json"]),
    payloadHash: String(row["payload_hash"]),
    currentNonce: typeof current === "string" ? current : null,
  }
}

/**
 * Prepares (or re-prepares) the approval card: issues a fresh nonce for a pending intent and
 * supersedes the previous one. Returns the nonce with the stored canonical payload and its hash.
 * One whose time is up is let go instead.
 */
export function issueNonce(
  db: DatabaseSync,
  intentId: string,
  now: Date = new Date()
): PreparedApproval {
  return atomically(db, () => {
    expireLapsed(db, intentId, now.getTime())
    const intent = intentRow(db, intentId)
    if (intent === undefined) return { ok: false, code: "not_found" }
    if (intent.state !== "pending") return { ok: false, code: "not_pending" }
    return {
      ok: true,
      intentId,
      payload: intent.payloadJson,
      payloadHash: hashCanonicalString(intent.payloadJson),
      nonce: issueCurrentNonce(db, intentId),
    }
  })
}

export type DecodedAssertion = {
  credentialId: string
  authenticatorData: Buffer
  clientDataJSON: Buffer
  signature: Buffer
}

/** Decodes the four base64url fields of an assertion; undefined when any is not base64url. */
export function decodeAssertion(
  assertion: ApprovalAssertion
): DecodedAssertion | undefined {
  const authenticatorData = fromBase64url(assertion.authenticatorData)
  const clientDataJSON = fromBase64url(assertion.clientDataJSON)
  const signature = fromBase64url(assertion.signature)
  if (
    fromBase64url(assertion.credentialId) === undefined ||
    authenticatorData === undefined ||
    clientDataJSON === undefined ||
    signature === undefined
  ) {
    return undefined
  }
  return {
    credentialId: assertion.credentialId,
    authenticatorData,
    clientDataJSON,
    signature,
  }
}

/** What a passing check hands to the commit. */
export type VerifiedApproval = {
  intentId: string
  nonce: string
  /** The canonical payload the signature was checked against, and its hash. */
  payloadJson: string
  payloadHash: string
  credentialId: string
  storedSignCount: number
  signCount: number
  signature: string
}

export type CheckResult =
  | { ok: true; approval: VerifiedApproval }
  | { ok: false; reason: RefusalReason }

/** Accepts a counter that grows, or a counter that stays at zero (authenticators that do not count, such as synced passkeys). */
export function signCountAccepted(stored: number, received: number): boolean {
  return received > stored || (stored === 0 && received === 0)
}

/** What a genuine assertion proves, before its challenge is compared with anything. */
export type SignedAssertion =
  | {
      ok: true
      /** The challenge the device signed, base64url. The caller compares it. */
      challenge: string
      credentialId: string
      storedSignCount: number
      signCount: number
    }
  | { ok: false; reason: RefusalReason }

/**
 * Every check of an assertion that does not depend on what it approves: it decodes, comes from an
 * enrolled, unrevoked credential, passes the ceremony checks and the signature, and carries a
 * valid sign count.
 */
export function checkSignedAssertion(
  db: DatabaseSync,
  config: WebAuthnConfig,
  assertion: ApprovalAssertion
): SignedAssertion {
  const refuse = (reason: RefusalReason): SignedAssertion => ({
    ok: false,
    reason,
  })
  const decoded = decodeAssertion(assertion)
  const clientData =
    decoded === undefined ? undefined : parseClientData(decoded.clientDataJSON)
  const authData =
    decoded === undefined
      ? undefined
      : parseAuthenticatorData(decoded.authenticatorData)
  if (
    decoded === undefined ||
    clientData === undefined ||
    authData === undefined
  ) {
    return refuse("malformed")
  }
  // The credential roster is authority: a key the protected checkpoint does not hold is not one.
  requireControlState(db)
  const credential = db
    .prepare(
      "SELECT public_key, sign_count, revoked_at, kind FROM credentials WHERE credential_id = ?"
    )
    .get(decoded.credentialId)
  if (credential === undefined) return refuse("unknown_credential")
  if (credential["revoked_at"] !== null) return refuse("revoked_credential")
  const ceremony = checkCeremony(
    config,
    assertionType(credential["kind"]),
    clientData,
    authData
  )
  if (ceremony !== undefined) return refuse(ceremony)
  const publicKey = Buffer.from(String(credential["public_key"]), "base64url")
  if (
    !verifyAssertionSignature(
      publicKey,
      decoded.authenticatorData,
      decoded.clientDataJSON,
      decoded.signature
    )
  ) {
    return refuse("bad_signature")
  }
  const storedSignCount = Number(credential["sign_count"])
  if (!signCountAccepted(storedSignCount, authData.signCount)) {
    return refuse("sign_count")
  }
  return {
    ok: true,
    challenge: clientData.challenge,
    credentialId: decoded.credentialId,
    storedSignCount,
    signCount: authData.signCount,
  }
}

/**
 * Every check of an approval, read-only. The nonce must be the intent's current, unused nonce
 * and the intent pending; the assertion must pass the ceremony checks, verify against an
 * enrolled, unrevoked credential and carry a valid sign count; and its challenge must equal the
 * one rebuilt from the hash of the stored payload. A failing challenge is `approval_mismatch`.
 */
export function checkApproval(
  db: DatabaseSync,
  config: WebAuthnConfig,
  request: ApprovalRequest
): CheckResult {
  const refuse = (reason: RefusalReason): CheckResult => ({
    ok: false,
    reason,
  })
  const intent = intentRow(db, request.intentId)
  if (intent === undefined) return refuse("unknown_intent")
  const nonce = db
    .prepare("SELECT intent_id, used_at FROM approval_nonces WHERE nonce = ?")
    .get(request.nonce)
  if (nonce === undefined) return refuse("unknown_nonce")
  if (nonce["intent_id"] !== intent.id) return refuse("foreign_nonce")
  if (nonce["used_at"] !== null) return refuse("nonce_used")
  if (intent.state !== "pending") return refuse("not_pending")
  if (intent.currentNonce !== request.nonce) return refuse("stale_nonce")

  const signed = checkSignedAssertion(db, config, request.assertion)
  if (!signed.ok) return refuse(signed.reason)
  // Never trust the stored hash alone: recompute it from the stored bytes.
  const hash = hashCanonicalString(intent.payloadJson)
  const expected = approvalChallenge(hash, intent.id, request.nonce)
  if (
    hash !== intent.payloadHash ||
    signed.challenge !== expected.toString("base64url")
  ) {
    return refuse("approval_mismatch")
  }
  return {
    ok: true,
    approval: {
      intentId: intent.id,
      nonce: request.nonce,
      payloadJson: intent.payloadJson,
      payloadHash: hash,
      credentialId: signed.credentialId,
      storedSignCount: signed.storedSignCount,
      signCount: signed.signCount,
      signature: request.assertion.signature,
    },
  }
}

/** Keeps what the owner approved, so an altered intent can be compared with it (ADR 0024). */
function keepCopy(
  db: DatabaseSync,
  intentId: string,
  payloadJson: string
): void {
  db.prepare(
    "INSERT INTO approved_payloads (intent_id, payload_json) VALUES (?, ?)"
  ).run(intentId, payloadJson)
}

const LOST = new Error("approval lost the race")

/**
 * Decides a checked approval in one transaction: the intent moves pending to approved only if it
 * still holds the signed nonce, the credential's counter is advanced only if it is still the one
 * checked and the credential is not revoked, the nonce is marked used, and the approval row and
 * the copy of what was signed are written. If anything moved since the check, nothing is written and the result is false.
 */
export function commitApproval(
  db: DatabaseSync,
  approval: VerifiedApproval,
  now: Date = new Date()
): boolean {
  return commitApprovals(db, [approval], now)
}

/**
 * commitApproval for one or more intents approved by the same assertion, all or none: one
 * counter advance, and one approval row per intent with its own nonce and payload hash. `also`
 * runs inside the same transaction once every intent is decided.
 */
export function commitApprovals(
  db: DatabaseSync,
  approvals: readonly VerifiedApproval[],
  now: Date,
  also?: () => void
): boolean {
  const [signed] = approvals
  if (signed === undefined) return false
  try {
    return atomically(db, () => {
      const decidedAt = now.toISOString()
      const { changes } = db
        .prepare(
          "UPDATE credentials SET sign_count = ? WHERE credential_id = ? AND sign_count = ? AND revoked_at IS NULL"
        )
        .run(signed.signCount, signed.credentialId, signed.storedSignCount)
      if (Number(changes) !== 1) throw LOST
      for (const approval of approvals) {
        const decided = decidePending(
          db,
          approval.intentId,
          "approved",
          "approver",
          { nonce: approval.nonce }
        )
        if (decided === undefined) throw LOST
        db.prepare(
          "UPDATE approval_nonces SET used_at = ? WHERE nonce = ?"
        ).run(decidedAt, approval.nonce)
        db.prepare(
          `INSERT INTO approvals (intent_id, bundle_hash, decision, signature, credential_id, sign_count, nonce, decided_at, reason_code)
           VALUES (?, ?, 'approved', ?, ?, ?, ?, ?, NULL)`
        ).run(
          approval.intentId,
          approval.payloadHash,
          approval.signature,
          approval.credentialId,
          approval.signCount,
          approval.nonce,
          decidedAt
        )
        // The bytes that were checked, not the row read again.
        keepCopy(db, approval.intentId, approval.payloadJson)
      }
      also?.()
      return true
    })
  } catch (error) {
    if (error === LOST) return false
    throw error
  }
}

const hex = (value: string) => sha256(value).toString("hex")

function auditRefusal(
  db: DatabaseSync,
  request: ApprovalRequest,
  reason: RefusalReason
): void {
  append(db, {
    actor: "approver",
    action:
      reason === "approval_mismatch"
        ? "alert.approval_mismatch"
        : `approval.refused.${reason}`,
    target: request.intentId,
    detailHash: payloadHash({
      reason,
      intent_id: request.intentId,
      nonce_sha256: hex(request.nonce),
      credential_sha256: hex(request.assertion.credentialId),
    }),
  })
}

export function insertRejection(
  db: DatabaseSync,
  intentId: string,
  bundleHash: string,
  reasonCode: string | null
): void {
  db.prepare(
    `INSERT INTO approvals (intent_id, bundle_hash, decision, signature, credential_id, sign_count, nonce, decided_at, reason_code)
     VALUES (?, ?, 'rejected', NULL, NULL, NULL, NULL, ?, ?)`
  ).run(intentId, bundleHash, new Date().toISOString(), reasonCode)
}

/**
 * The approval burst reminder: whether more passkey approvals than the threshold fell in the
 * window ending now. Rows that share a signature are one approval, so a batch counts once.
 * Throws on settings that make no sense, before anything is committed.
 */
export function nudgeRule(options: {
  threshold?: number
  windowMs?: number
}): (db: DatabaseSync, now: Date) => boolean {
  const threshold = options.threshold ?? 5
  const windowMs = options.windowMs ?? 120_000
  if (
    !Number.isSafeInteger(threshold) ||
    threshold < 0 ||
    !Number.isSafeInteger(windowMs) ||
    windowMs < 1
  )
    throw new Error("invalid approval nudge settings")
  return (db, now) => {
    const recent = db
      .prepare(
        "SELECT count(DISTINCT signature) AS count FROM approvals WHERE decision = 'approved' AND decided_at >= ? AND decided_at <= ?"
      )
      .get(new Date(now.getTime() - windowMs).toISOString(), now.toISOString())
    return Number(recent?.["count"] ?? 0) > threshold
  }
}

/**
 * Verifies an approval and, when it passes, decides the intent (see commitApproval). A
 * challenge or payload mismatch rejects the intent and appends an `alert.approval_mismatch`
 * row; every other refusal leaves the intent as it was. Each outcome is audited, and the
 * caller only ever learns that the approval was refused.
 */
export function verifyApproval(
  db: DatabaseSync,
  config: WebAuthnConfig,
  request: ApprovalRequest,
  options: { now?: () => Date; threshold?: number; windowMs?: number } = {}
): ApprovalResult {
  const now = (options.now ?? (() => new Date()))()
  // A signature that comes after its time approves nothing.
  if (expireLapsed(db, request.intentId, now.getTime()) !== undefined) {
    auditRefusal(db, request, "lapsed")
    return { ok: false, error: "approval_refused" }
  }
  // What the owner has since closed for its proposer is let go, not run, however it is answered.
  if (expireClosed(db, request.intentId)) {
    auditRefusal(db, request, "closed")
    return { ok: false, error: "approval_refused" }
  }
  if (expireAgain(db, request.intentId)) {
    auditRefusal(db, request, "already_again")
    return { ok: false, error: "approval_refused" }
  }
  const checked = checkApproval(db, config, request)
  let reason: RefusalReason
  if (checked.ok) {
    const nudged = nudgeRule(options)
    if (commitApproval(db, checked.approval, now)) {
      return {
        ok: true,
        intentId: request.intentId,
        state: "approved",
        nudge: nudged(db, now),
      }
    }
    reason = "lost_race"
  } else {
    reason = checked.reason
  }
  atomically(db, () => {
    const rejected =
      reason === "approval_mismatch"
        ? decidePending(db, request.intentId, "rejected", "system", {
            reason: "approval_mismatch",
          })
        : undefined
    if (rejected !== undefined) {
      insertRejection(db, request.intentId, rejected, "approval_mismatch")
    }
    auditRefusal(db, request, reason)
  })
  return { ok: false, error: "approval_refused" }
}

export type TapResult =
  | { ok: true; intentId: string; state: "approved" }
  | {
      ok: false
      code:
        | "not_found"
        | "not_pending"
        | "needs_passkey"
        | "closed"
        | "lapsed"
        | "mismatch"
        | "changed"
    }

type TapRefusal = Extract<TapResult, { ok: false }>["code"]

/** What a tap approves: the stored words and their hash, and whether only by itself. */
type Tapped = { hash: string; payloadJson: string; alone: boolean }

/**
 * Why a tap may not approve a stored intent, or what it approves. `shown` is the hash of the
 * payload the owner had on screen: a tap says yes to those words and to no others.
 */
function tapCheck(
  db: DatabaseSync,
  intentId: string,
  shown: string,
  now: Date
): Tapped | TapRefusal {
  const row = db
    .prepare(
      "SELECT kind, state, payload_json, payload_hash, injection_reasons_json, edited_from FROM intents WHERE id = ?"
    )
    .get(intentId)
  if (row === undefined) return "not_found"
  if (row["state"] !== "pending") return "not_pending"
  if (confirmOf(db, intentId, row) !== "tap") return "needs_passkey"
  if (expireLapsed(db, intentId, now.getTime()) !== undefined) return "lapsed"
  if (expireClosed(db, intentId)) return "closed"
  // Never trust the stored hash alone: recompute it from the stored bytes.
  const payloadJson = String(row["payload_json"])
  const hash = hashCanonicalString(payloadJson)
  if (hash !== row["payload_hash"]) return "mismatch"
  if (hash !== shown) return "changed"
  return { hash, payloadJson, alone: tappedAlone(confirmRow(row)) }
}

/** Audits a refused tap. An intent whose stored words are not what was proposed ends there. */
function recordTapRefusal(
  db: DatabaseSync,
  code: TapRefusal | "alone",
  intentId: string
): void {
  if (code === "mismatch") {
    const rejected = decidePending(db, intentId, "rejected", "system", {
      reason: "approval_mismatch",
    })
    if (rejected !== undefined)
      insertRejection(db, intentId, rejected, "approval_mismatch")
  }
  append(db, {
    actor: "approver",
    action:
      code === "mismatch"
        ? "alert.approval_mismatch"
        : `approval.refused.${code}`,
    target: intentId,
    detailHash: payloadHash({ reason: code, intent_id: intentId }),
  })
}

function commitTap(
  db: DatabaseSync,
  intentId: string,
  { hash, payloadJson }: Tapped,
  now: Date
): void {
  if (decidePending(db, intentId, "approved", "approver") === undefined)
    throw new Error("a waiting intent was decided inside this transaction")
  db.prepare(
    "INSERT INTO tap_approvals (intent_id, payload_hash, decided_at) VALUES (?, ?, ?)"
  ).run(intentId, hash, now.toISOString())
  keepCopy(db, intentId, payloadJson)
}

/**
 * Approves a pending intent with a tap: a signed-in session and no passkey (ADR 0023). Only a kind
 * that tells nobody else and that eido can undo takes one, and outside the owner's own to-dos never
 * one from material that tried to give eido orders. The executor works the strength out again
 * before it runs anything, so a row in `tap_approvals` alone lets nothing else go.
 */
export function tapApproval(
  db: DatabaseSync,
  intentId: string,
  { payloadHash: shown }: GateTapRequest,
  now: Date = new Date()
): TapResult {
  return atomically(db, () => {
    const checked = tapCheck(db, intentId, shown, now)
    if (typeof checked === "string") {
      recordTapRefusal(db, checked, intentId)
      return { ok: false, code: checked }
    }
    commitTap(db, intentId, checked, now)
    return { ok: true, intentId, state: "approved" }
  })
}

export type TapsResult =
  | { ok: true; intentIds: string[] }
  | {
      ok: false
      code: TapRefusal | "duplicate" | "alone"
      intentId: string
    }

/**
 * `tapApproval` for several intents at once. Every one is checked before any is approved, in one
 * transaction: one that may not go stops them all. So does one that the owner has to approve by
 * itself.
 */
export function tapApprovals(
  db: DatabaseSync,
  items: GateTapDecisionRequest["items"],
  now: Date = new Date()
): TapsResult {
  const refuse = (code: TapRefusal | "alone", intentId: string): TapsResult => {
    recordTapRefusal(db, code, intentId)
    return { ok: false, code, intentId }
  }
  return atomically(db, (): TapsResult => {
    const taps = new Map<string, Tapped>()
    for (const { intentId, payloadHash: shown } of items) {
      if (taps.has(intentId)) return { ok: false, code: "duplicate", intentId }
      const checked = tapCheck(db, intentId, shown, now)
      if (typeof checked === "string") return refuse(checked, intentId)
      if (checked.alone && items.length > 1) return refuse("alone", intentId)
      taps.set(intentId, checked)
    }
    for (const [intentId, tap] of taps) commitTap(db, intentId, tap, now)
    append(db, {
      actor: "approver",
      action: "approval.batch",
      target: `tap:${String(taps.size)}`,
      detailHash: payloadHash({
        items: [...taps].map(([intent_id, { hash }]) => ({
          intent_id,
          payload_hash: hash,
        })),
      }),
    })
    return { ok: true, intentIds: [...taps.keys()] }
  })
}

/** The owner's reject of a pending intent, with an optional reason code for the eval set. */
export function reject(
  db: DatabaseSync,
  intentId: string,
  reasonCode?: GateRejectReason
): RejectResult {
  return atomically(db, () => {
    const decided = decidePending(
      db,
      intentId,
      "rejected",
      "approver",
      reasonCode === undefined ? {} : { reason: reasonCode }
    )
    if (decided === undefined) {
      const code =
        intentRow(db, intentId) === undefined ? "not_found" : "not_pending"
      append(db, {
        actor: "approver",
        action: `approval.reject_refused.${code}`,
        target: intentId,
        detailHash: payloadHash({ reason: code, intent_id: intentId }),
      })
      return { ok: false, code }
    }
    insertRejection(db, intentId, decided, reasonCode ?? null)
    return { ok: true, intentId, state: "rejected" }
  })
}
