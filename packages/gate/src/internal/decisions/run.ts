import type { DatabaseSync } from "node:sqlite"
import type { GateLapseReason, Intent } from "@eido/schemas"
import { ControlStateError, requireControlState } from "../control-checkpoint"
import { letGoByEmailRule } from "../email-rule-mark"
import {
  AGAIN_REASON,
  askedAgain,
  CLOSED_REASON,
  confirmOf,
  lapsedBy,
  partyOf,
  unseenIn,
} from "../intents"
import { decideStep, unaskedKind } from "./places"
import { stepRules } from "./step-rules"

// The last word before a write runs (ADR 0023). A step may have waited for minutes or days, so
// what let it go is checked again against the rules in force now, and the owner's answer against
// the strength this kind needs.

export type StoredStep = {
  id: string
  hash: string
  tier: string
  /** The stored injection flag: null for a step from clean material. */
  injectionJson: string | null
}

/** Whether the owner signed this exact step with a passkey that is still theirs. */
export function ownerSigned(
  db: DatabaseSync,
  step: Pick<StoredStep, "id" | "hash">
): boolean {
  return (
    db
      .prepare(
        `SELECT a.bundle_hash FROM approvals a
         JOIN approval_nonces n ON n.nonce=a.nonce AND n.intent_id=a.intent_id
         JOIN credentials c ON c.credential_id=a.credential_id
         WHERE a.intent_id=? AND a.decision='approved' AND n.used_at IS NOT NULL AND c.revoked_at IS NULL`
      )
      .get(step.id)?.["bundle_hash"] === step.hash
  )
}

/** Whether the owner tapped this exact step, and it is one a tap is enough for. */
function tapped(
  db: DatabaseSync,
  step: StoredStep,
  kind: Intent["kind"]
): boolean {
  const row = db
    .prepare(
      `SELECT t.payload_hash, i.edited_from FROM tap_approvals t
       JOIN intents i ON i.id = t.intent_id WHERE t.intent_id = ?`
    )
    .get(step.id)
  return (
    row?.["payload_hash"] === step.hash &&
    confirmOf(db, step.id, {
      kind,
      injection_reasons_json: step.injectionJson,
      edited_from: row["edited_from"],
    }) === "tap"
  )
}

/** Whether the owner said yes to this exact step, as strongly as its kind needs. */
export function ownerApproved(
  db: DatabaseSync,
  step: StoredStep,
  kind: Intent["kind"]
): boolean {
  return ownerSigned(db, step) || tapped(db, step, kind)
}

/**
 * Why this step may not run now, or undefined when it may. `begun` is for one that runs in many
 * pieces and is under way: the same asked for again takes the place of one that still waits and does
 * not end that one, as its time does not (`lapsedBy`). Everything else is checked before each piece.
 */
export function runProblem(
  db: DatabaseSync,
  step: StoredStep,
  intent: Intent,
  begun = false
):
  | "invalid_state"
  | "missing_approval"
  | "asks_now"
  | "connector_unavailable"
  | typeof AGAIN_REASON
  | typeof CLOSED_REASON
  | GateLapseReason
  | undefined {
  const party = partyOf(db, step.id)
  if (step.tier === "approval") {
    if (!ownerApproved(db, step, intent.kind)) return "missing_approval"
    if (!begun && askedAgain(db, step.id)) return AGAIN_REASON
  } else {
    const unasked = unaskedKind(intent.kind, party)
    if (
      unasked === undefined ||
      (unasked === "rules" && !letGoByEmailRule(db, step.id, step.hash))
    )
      return "invalid_state"
  }
  // Approved in time, but it could not run then: what it answered is over now.
  const lapsed = lapsedBy(db, step.id, Date.now())
  if (lapsed !== undefined) return lapsed
  let act: number
  try {
    requireControlState(db)
    act = decideStep(stepRules(db), party, intent, unseenIn(db, step.id)).act
  } catch (error) {
    // The rules cannot be read while the Keychain is locked. Nothing runs until they can, and what
    // waits is kept: rules that are only out of reach have not closed anything.
    if (error instanceof ControlStateError) return "connector_unavailable"
    throw error
  }
  if (act === 0) return CLOSED_REASON
  return step.tier !== "approval" && act < 2 ? "asks_now" : undefined
}
