import type { DatabaseSync } from "node:sqlite"
import type { AccessConfirm, Intent } from "@eido/schemas"
import { ControlStateError, requireControlState } from "../control-checkpoint"
import { letGoByEmailRule } from "../email-rule-mark"
import {
  AGAIN_REASON,
  askedAgain,
  CLOSED_REASON,
  partyOf,
  putUpAgain,
} from "../intents"
import { confirmStored, decideStep, unaskedKind } from "./places"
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
function signed(db: DatabaseSync, step: StoredStep): boolean {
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

/** How a stored step is confirmed: as its kind is, except that what was altered is always signed. */
export function confirmStep(
  db: DatabaseSync,
  step: Pick<StoredStep, "id" | "injectionJson">,
  kind: unknown
): AccessConfirm {
  return putUpAgain(db, step.id)
    ? "passkey"
    : confirmStored(kind, step.injectionJson)
}

/** `confirmStep` as the phone reads it, for a waiting intent whose injection flag is parsed. */
export function confirmWaiting(
  db: DatabaseSync,
  intent: { id: string; kind: unknown; flagged: boolean }
): AccessConfirm {
  return confirmStep(
    db,
    { id: intent.id, injectionJson: intent.flagged ? "flagged" : null },
    intent.kind
  )
}

/** Whether the owner tapped this exact step, and it is one a tap is enough for. */
function tapped(
  db: DatabaseSync,
  step: StoredStep,
  kind: Intent["kind"]
): boolean {
  return (
    confirmStep(db, step, kind) === "tap" &&
    db
      .prepare("SELECT payload_hash FROM tap_approvals WHERE intent_id = ?")
      .get(step.id)?.["payload_hash"] === step.hash
  )
}

/** Whether the owner said yes to this exact step, as strongly as its kind needs. */
export function ownerApproved(
  db: DatabaseSync,
  step: StoredStep,
  kind: Intent["kind"]
): boolean {
  return signed(db, step) || tapped(db, step, kind)
}

/** Why this step may not run now, or undefined when it may. */
export function runProblem(
  db: DatabaseSync,
  step: StoredStep,
  intent: Intent
):
  | "invalid_state"
  | "missing_approval"
  | "asks_now"
  | "connector_unavailable"
  | typeof AGAIN_REASON
  | typeof CLOSED_REASON
  | undefined {
  const party = partyOf(db, step.id)
  if (step.tier === "approval") {
    if (!ownerApproved(db, step, intent.kind)) return "missing_approval"
    if (askedAgain(db, step.id)) return AGAIN_REASON
  } else {
    const unasked = unaskedKind(intent.kind, party)
    if (
      unasked === undefined ||
      (unasked === "rules" && !letGoByEmailRule(db, step.id, step.hash))
    )
      return "invalid_state"
  }
  let act: number
  try {
    requireControlState(db)
    act = decideStep(stepRules(db), party, intent).act
  } catch (error) {
    // The rules cannot be read while the Keychain is locked. Nothing runs until they can, and what
    // waits is kept: rules that are only out of reach have not closed anything.
    if (error instanceof ControlStateError) return "connector_unavailable"
    throw error
  }
  if (act === 0) return CLOSED_REASON
  return step.tier !== "approval" && act < 2 ? "asks_now" : undefined
}
