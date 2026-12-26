import type { DatabaseSync } from "node:sqlite"
import type { GateApiError, GateBatchDecisionRequest } from "@eido/schemas"
import {
  checkSignedAssertion,
  commitApprovals,
  insertRejection,
  nudgeRule,
} from "./approvals"
import type { RefusalReason, VerifiedApproval } from "./approvals"
import { append } from "./audit"
import { batchEligible, batchTogether } from "./batch-kinds"
import { hashCanonicalString, payloadHash } from "./canonical"
import {
  decidePending,
  expireAgain,
  expireClosed,
  expireLapsed,
} from "./intents"
import { atomically } from "./transaction"
import { batchApprovalChallenge, sha256 } from "./webauthn"
import type { WebAuthnConfig } from "./webauthn"

// One assertion approving several intents (ADR 0019). Every item is checked, and every item is
// decided, in one write transaction: there is no partial approval. Audit rows carry ids and
// hashes only.

/** What the caller is told about a refused batch. */
export type BatchRefusal = Extract<
  GateApiError,
  { code: "batch_refused" }
>["reason"]

export type BatchApprovalResult =
  | { ok: true; intentIds: string[]; nudge: boolean }
  | { ok: false; reason: BatchRefusal; intentId?: string }

type Refused = {
  reason: BatchRefusal
  /** The exact cause, for the audit action. */
  cause: BatchRefusal | RefusalReason
  intentId?: string
}

type CheckedItem = {
  intentId: string
  kind: unknown
  nonce: string
  payloadJson: string
  storedHash: string
}

/** One item's own checks: it exists, is pending, may be batched and holds this unused nonce. */
function checkItem(
  db: DatabaseSync,
  item: GateBatchDecisionRequest["items"][number],
  now: Date
): CheckedItem | BatchRefusal {
  const intent = db
    .prepare(
      "SELECT kind, state, payload_json, payload_hash, current_nonce, injection_reasons_json FROM intents WHERE id = ?"
    )
    .get(item.intentId)
  if (intent === undefined) return "not_found"
  if (intent["state"] !== "pending") return "not_pending"
  if (!batchEligible(intent["kind"], intent["injection_reasons_json"])) {
    return "ineligible"
  }
  if (
    expireLapsed(db, item.intentId, now.getTime()) !== undefined ||
    expireClosed(db, item.intentId) ||
    expireAgain(db, item.intentId)
  )
    return "not_pending"
  const nonce = db
    .prepare("SELECT intent_id, used_at FROM approval_nonces WHERE nonce = ?")
    .get(item.nonce)
  if (
    nonce === undefined ||
    nonce["intent_id"] !== item.intentId ||
    nonce["used_at"] !== null ||
    intent["current_nonce"] !== item.nonce
  ) {
    return "stale"
  }
  return {
    intentId: item.intentId,
    kind: intent["kind"],
    nonce: item.nonce,
    payloadJson: String(intent["payload_json"]),
    storedHash: String(intent["payload_hash"]),
  }
}

function check(
  db: DatabaseSync,
  config: WebAuthnConfig,
  request: GateBatchDecisionRequest,
  now: Date
): VerifiedApproval[] | Refused {
  const refuse = (
    reason: BatchRefusal,
    intentId?: string,
    cause: Refused["cause"] = reason
  ): Refused => ({
    reason,
    cause,
    ...(intentId === undefined ? {} : { intentId }),
  })
  const ids = new Set<string>()
  const nonces = new Set<string>()
  const items: CheckedItem[] = []
  for (const item of request.items) {
    if (ids.has(item.intentId) || nonces.has(item.nonce)) {
      return refuse("duplicate", item.intentId)
    }
    ids.add(item.intentId)
    nonces.add(item.nonce)
    const checked = checkItem(db, item, now)
    if (typeof checked === "string") return refuse(checked, item.intentId)
    if (!batchTogether(checked.kind, (items[0] ?? checked).kind))
      return refuse("ineligible", item.intentId)
    items.push(checked)
  }
  const signed = checkSignedAssertion(db, config, request.assertion)
  if (!signed.ok) return refuse("signature", undefined, signed.reason)
  // Never trust a stored hash alone: recompute each from the stored bytes.
  const hashed = items.map((item) => ({
    ...item,
    payloadHash: hashCanonicalString(item.payloadJson),
  }))
  const altered = hashed.find((item) => item.payloadHash !== item.storedHash)
  if (altered !== undefined) {
    return refuse("changed", altered.intentId, "approval_mismatch")
  }
  if (
    signed.challenge !== batchApprovalChallenge(hashed).toString("base64url")
  ) {
    return refuse("signature", undefined, "approval_mismatch")
  }
  return hashed.map((item) => ({
    intentId: item.intentId,
    nonce: item.nonce,
    payloadJson: item.payloadJson,
    payloadHash: item.payloadHash,
    credentialId: signed.credentialId,
    storedSignCount: signed.storedSignCount,
    signCount: signed.signCount,
    signature: request.assertion.signature,
  }))
}

const hex = (value: string) => sha256(value).toString("hex")

/**
 * Audits a refused batch. As for a single approval, a mismatch is an alert, and an intent whose
 * stored payload no longer matches its hash is rejected. No other item is touched.
 */
function recordRefusal(
  db: DatabaseSync,
  request: GateBatchDecisionRequest,
  refused: Refused
): void {
  if (refused.reason === "changed" && refused.intentId !== undefined) {
    const rejected = decidePending(db, refused.intentId, "rejected", "system", {
      reason: "approval_mismatch",
    })
    if (rejected !== undefined) {
      insertRejection(db, refused.intentId, rejected, "approval_mismatch")
    }
  }
  append(db, {
    actor: "approver",
    action:
      refused.cause === "approval_mismatch"
        ? "alert.approval_mismatch"
        : `approval.batch_refused.${refused.cause}`,
    target: refused.intentId ?? "batch",
    detailHash: payloadHash({
      reason: refused.cause,
      intent_ids: request.items.map((item) => item.intentId),
      nonce_sha256: request.items.map((item) => hex(item.nonce)),
      credential_sha256: hex(request.assertion.credentialId),
    }),
  })
}

/**
 * Verifies one assertion over several intents and, when every check passes, approves them all:
 * one counter advance, one approval row per intent, and one `approval.batch` audit row whose
 * detail hash covers the intent ids and payload hashes in signed order. Any failure approves
 * nothing.
 */
export function verifyBatchApproval(
  db: DatabaseSync,
  config: WebAuthnConfig,
  request: GateBatchDecisionRequest,
  options: { now?: () => Date; threshold?: number; windowMs?: number } = {}
): BatchApprovalResult {
  const nudged = nudgeRule(options)
  return atomically(db, (): BatchApprovalResult => {
    const now = (options.now ?? (() => new Date()))()
    let checked = check(db, config, request, now)
    if (Array.isArray(checked)) {
      const approvals = checked
      const committed = commitApprovals(db, approvals, now, () => {
        append(db, {
          actor: "approver",
          action: "approval.batch",
          target: `batch:${hex(request.assertion.signature).slice(0, 32)}`,
          detailHash: payloadHash({
            items: approvals.map((approval) => ({
              intent_id: approval.intentId,
              payload_hash: approval.payloadHash,
            })),
          }),
        })
      })
      if (committed) {
        return {
          ok: true,
          intentIds: approvals.map((approval) => approval.intentId),
          nudge: nudged(db, now),
        }
      }
      checked = { reason: "stale", cause: "lost_race" }
    }
    recordRefusal(db, request, checked)
    return {
      ok: false,
      reason: checked.reason,
      ...(checked.intentId === undefined ? {} : { intentId: checked.intentId }),
    }
  })
}
