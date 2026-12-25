import type { DatabaseSync } from "node:sqlite"
import { validateIntent } from "@eido/schemas"
import type { GateAlteredApproval, Intent } from "@eido/schemas"
import { reject } from "./approvals"
import { append } from "./audit"
import { hashCanonicalString, payloadHash } from "./canonical"
import {
  intentSummary,
  proposeApprovedAgain,
  proposedAgain,
  recordAlteredDiscarded,
  transitionDetail,
} from "./intents"
import type { MessagesSendRefusalCode } from "./messages/refusal"
import type { Policy } from "./policy"
import { ALTERED_DISCARDED } from "./settled-reasons"
import { atomically } from "./transaction"

// What the owner can do about a write the executor stopped because the stored intent no longer
// matched what they approved (ADR 0024). The copy kept with the approval is trusted no more than
// the row it is compared with: it is shown as theirs only when its recomputed hash is the one in
// the approval and in the audit row of that approval, and it is sent only as a new intent under a
// new passkey signature. Nothing here runs a write, and no failed intent is opened again.

/** Why the approved version cannot be put up again. */
type Stuck = Exclude<GateAlteredApproval["resend"], "available" | "resent">
type Next = NonNullable<GateAlteredApproval["next"]>

/** `signed` is the canonical payload the owner approved, once its hash has checked out. */
type Altered = {
  id: string
  kind: string
  approvedAt?: string
  stoppedAt: string
  became: string
} & (
  | { resend: "available"; signed: string }
  | { resend: "resent"; signed?: string; next: Next }
  | { resend: Stuck; signed?: string }
)

/** The owner's approvals, signed or tapped: `hash` is of the payload they were shown. */
const APPROVED = `(SELECT intent_id, bundle_hash AS hash, decided_at FROM approvals WHERE decision = 'approved'
  UNION ALL SELECT intent_id, payload_hash, decided_at FROM tap_approvals)`

/** Stopped by the executor before it claimed the write; the row says which transition did it. */
const STOPPED = `SELECT i.kind, i.payload_json, a.ts,
    EXISTS (SELECT 1 FROM intent_events d
            WHERE d.intent_id = i.id AND d.reason = '${ALTERED_DISCARDED}') AS discarded
  FROM intents i JOIN intent_events e ON e.intent_id = i.id JOIN audit_log a ON a.seq = e.audit_seq
  WHERE i.id = ? AND i.state = 'failed'
    AND e.from_state IN ('proposed', 'approved') AND e.to_state = 'failed'
    AND a.actor = 'executor' AND a.action = 'alert.hash_mismatch'`

/**
 * Whether `json` is what `id` was approved with, by the owner or by their rules: its hash is the
 * one bound into the audit row of that approval, which nobody can change unseen.
 */
export function isAsApproved(
  db: DatabaseSync,
  id: string,
  json: string,
  by: "owner" | "anyone" = "anyone"
): boolean {
  const hash = hashCanonicalString(json)
  const bound = (from: "pending" | "proposed", actor: "approver" | "policy") =>
    db
      .prepare(
        `SELECT 1 FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq
         WHERE e.intent_id = ? AND a.target = e.intent_id AND a.actor = ?
           AND a.action = 'intent.transition' AND a.detail_hash = ?`
      )
      .get(id, actor, transitionDetail(from, "approved", null, hash)) !==
    undefined
  return (
    bound("pending", "approver") ||
    (by === "anyone" && bound("proposed", "policy"))
  )
}

/** What the owner approved for `id`, or why there is nothing to show for it. */
export function approvedCopy(
  db: DatabaseSync,
  id: string
): { ok: true; json: string } | { ok: false; why: "no_copy" | "copy_changed" } {
  const row = db
    .prepare(
      `SELECT s.payload_json, p.hash FROM approved_payloads s
       JOIN ${APPROVED} p ON p.intent_id = s.intent_id WHERE s.intent_id = ?`
    )
    .get(id)
  if (row === undefined) return { ok: false, why: "no_copy" }
  const json = String(row["payload_json"])
  return hashCanonicalString(json) === row["hash"] &&
    isAsApproved(db, id, json, "owner")
    ? { ok: true, json }
    : { ok: false, why: "copy_changed" }
}

/**
 * Whether a call for this write may have gone out. The executor never fails an intent as altered
 * once it is claimed; this holds for rows from before that rule, and against a removed claim: the
 * log also says when the write was claimed, and a claim is given up only when nothing was sent.
 */
function mayHaveRun(db: DatabaseSync, id: string): boolean {
  const recorded = db
    .prepare(
      `SELECT 1 FROM execution_attempts WHERE intent_id = ?1 AND direction = 'execute'
       UNION ALL SELECT 1 FROM executions WHERE intent_id = ?1`
    )
    .get(id)
  const last = db
    .prepare(
      `SELECT action FROM audit_log WHERE target = ? AND actor = 'executor'
         AND action IN ('execute.started', 'execute.refused.session_unavailable')
       ORDER BY seq DESC LIMIT 1`
    )
    .get(id)
  return recorded !== undefined || last?.["action"] === "execute.started"
}

function resentAs(db: DatabaseSync, id: string): Next | undefined {
  const link = db
    .prepare("SELECT intent_id FROM altered_resends WHERE original_id = ?")
    .get(id)
  const next =
    link === undefined
      ? undefined
      : intentSummary(db, String(link["intent_id"]))
  return next === undefined ? undefined : { id: next.id, state: next.state }
}

/** The stopped write `id`, or why there is none to settle. */
export function alteredApproval(
  db: DatabaseSync,
  id: string
): Altered | "not_found" | "not_altered" {
  const row = db.prepare(STOPPED).get(id)
  if (row === undefined)
    return intentSummary(db, id) === undefined ? "not_found" : "not_altered"
  if (row["discarded"] === 1) return "not_altered"
  const approvedAt = db
    .prepare(`SELECT decided_at FROM ${APPROVED} WHERE intent_id = ?`)
    .get(id)?.["decided_at"]
  const copy = approvedCopy(db, id)
  const next = resentAs(db, id)
  const signed = copy.ok ? { signed: copy.json } : {}
  const about = {
    id,
    kind: String(row["kind"]),
    ...(typeof approvedAt === "string" ? { approvedAt } : {}),
    stoppedAt: String(row["ts"]),
    became: String(row["payload_json"]),
  }
  if (next !== undefined) return { ...about, ...signed, resend: "resent", next }
  if (mayHaveRun(db, id)) return { ...about, ...signed, resend: "may_have_run" }
  if (!copy.ok) return { ...about, resend: copy.why }
  return proposedAgain(db, id, copy.json)
    ? { ...about, ...signed, resend: "already_again" }
    : { ...about, resend: "available", signed: copy.json }
}

/** The approved intent behind an altered one, for the checks a caller makes before `resendApproved`. */
export function approvedIntent(
  db: DatabaseSync,
  id: string
): Intent | undefined {
  const copy = approvedCopy(db, id)
  if (!copy.ok) return undefined
  const checked = validateIntent(JSON.parse(copy.json))
  return checked.ok ? checked.value : undefined
}

export type AlteredRefusal =
  | "not_found"
  | "not_altered"
  | Stuck
  | "already_decided"
  | "copy_differs"
  | "invalid_payload"
  | "forbidden"

function refused(
  db: DatabaseSync,
  step: "resend" | "discard",
  id: string,
  code: AlteredRefusal
): { ok: false; code: AlteredRefusal } {
  append(db, {
    actor: "approver",
    action: `altered.${step}_refused.${code}`,
    target: id,
    detailHash: payloadHash({ reason: code, intent_id: id }),
  })
  return { ok: false, code }
}

/**
 * Puts what the owner had approved up for a new approval. Every check and the new intent share one
 * write transaction, and the link's key is the altered intent, so however often this is asked there
 * is one new intent; asking again while it waits answers with the same one.
 */
export function resendApproved(
  db: DatabaseSync,
  policy: Policy,
  id: string,
  messagesRefusal?: MessagesSendRefusalCode
):
  | { ok: true; intentId: string; created: boolean }
  | { ok: false; code: AlteredRefusal } {
  return atomically(db, () => {
    const altered = alteredApproval(db, id)
    if (typeof altered === "string") return refused(db, "resend", id, altered)
    if (altered.resend === "resent") {
      const { next } = altered
      if (next.state !== "pending")
        return refused(db, "resend", id, "already_decided")
      const waiting = db
        .prepare("SELECT payload_json FROM intents WHERE id = ?")
        .get(next.id)?.["payload_json"]
      return waiting === altered.signed
        ? { ok: true, intentId: next.id, created: false }
        : refused(db, "resend", id, "copy_differs")
    }
    if (altered.resend !== "available")
      return refused(db, "resend", id, altered.resend)
    const { signed } = altered
    const proposed = proposeApprovedAgain(
      db,
      policy,
      id,
      signed,
      messagesRefusal
    )
    if (!proposed.ok) return refused(db, "resend", id, proposed.code)
    db.prepare(
      "INSERT INTO altered_resends (original_id, intent_id) VALUES (?, ?)"
    ).run(id, proposed.intentId)
    append(db, {
      actor: "approver",
      action: "altered.resend_proposed",
      target: id,
      detailHash: payloadHash({
        intent_id: id,
        resent_as: proposed.intentId,
        payload_hash: hashCanonicalString(signed),
      }),
    })
    return { ok: true, intentId: proposed.intentId, created: true }
  })
}

/** Whether nothing can come of a proposal: it was turned down, and not to be reworded. */
const turnedDown = (db: DatabaseSync, next: Next): boolean =>
  next.state === "rejected" &&
  db.prepare("SELECT 1 FROM intents WHERE edited_from = ?").get(next.id) ===
    undefined

/**
 * The owner lets the altered write go: nothing is sent, the kept copy is deleted, and a proposal
 * made from it that still waits is rejected. One that was turned down already leaves nothing to
 * reject. Refused once that proposal was approved or reworded: something may come of it.
 */
export function discardAltered(
  db: DatabaseSync,
  id: string
): { ok: true } | { ok: false; code: AlteredRefusal } {
  return atomically(db, () => {
    const altered = alteredApproval(db, id)
    if (typeof altered === "string") return refused(db, "discard", id, altered)
    if (
      altered.resend === "resent" &&
      !turnedDown(db, altered.next) &&
      !reject(db, altered.next.id).ok
    )
      return refused(db, "discard", id, "already_decided")
    recordAlteredDiscarded(db, id)
    db.prepare("DELETE FROM approved_payloads WHERE intent_id = ?").run(id)
    return { ok: true }
  })
}
