import type { DatabaseSync } from "node:sqlite"
import { transition } from "./intents"
import { atomically } from "./transaction"

/** The reasons the owner's answer leaves on the intent's history row (never a payload). */
export const RESOLVED_HAPPENED = "owner_resolved_happened"
export const RESOLVED_NOT_HAPPENED = "owner_resolved_not_happened"

export type ResolveResult =
  | { ok: true; state: "executed" | "failed" }
  | { ok: false; code: "not_found" | "not_unknown" }

/**
 * Records the owner's answer for an approved write whose outcome is unknown (#981): the executor
 * claimed its one attempt, sent the write and never learned the result (a timeout, an output
 * overflow, or a crash mid-run). That is an `approved` intent with a kept `execution_attempts`
 * row and no `executions` row. Nothing here sends anything.
 *
 * `happened` moves the intent to `executed`; otherwise to `failed`. Either move is the one audit
 * row of `transition` (hashes and ids only). The attempt row stays, so no path runs the write
 * again: the executor refuses a non-approved intent, and the helper's idempotency journal is never
 * asked again. No `executions` row is written, because the gate holds no upstream result, so the
 * write has no receipt and no inverse and Undo is never offered for it.
 *
 * The check and the move share one write transaction (a conditional state change under
 * `BEGIN IMMEDIATE`), so two overlapping answers resolve once and the second is `not_unknown`.
 */
export function resolveUnknownOutcome(
  db: DatabaseSync,
  id: string,
  happened: boolean
): ResolveResult {
  return atomically(db, () => {
    const row = db.prepare("SELECT state FROM intents WHERE id = ?").get(id)
    if (row === undefined) return { ok: false, code: "not_found" } as const
    const attempted =
      db
        .prepare(
          "SELECT 1 FROM execution_attempts WHERE intent_id = ? AND direction = 'execute'"
        )
        .get(id) !== undefined
    const recorded =
      db.prepare("SELECT 1 FROM executions WHERE intent_id = ?").get(id) !==
      undefined
    if (row["state"] !== "approved" || !attempted || recorded) {
      return { ok: false, code: "not_unknown" } as const
    }
    const to = happened ? "executed" : "failed"
    transition(
      db,
      id,
      to,
      "approver",
      happened ? RESOLVED_HAPPENED : RESOLVED_NOT_HAPPENED
    )
    return { ok: true, state: to } as const
  })
}
