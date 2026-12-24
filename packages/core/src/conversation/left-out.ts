import type { DatabaseSync } from "node:sqlite"

// Turns the transcript keeps and no model or search reads again (ADR 0026).

/** Holds for a row of `conversation_turns` that prompts, digests and the chat search may use. */
export const TURN_IN_USE_SQL =
  "conversation_turns.id NOT IN (SELECT turn_id FROM conversation_turns_left_out)"

/**
 * Leaves `turns` out and deletes the digest of every conversation that holds one, whether or not it
 * covers the turn: what a summary took from where cannot be told. The caller owns the transaction,
 * and calls `dropLeftOut` once it has committed, since the search index is a file of its own.
 */
export function leaveOutTurns(
  db: DatabaseSync,
  turns: readonly string[]
): void {
  const ids = JSON.stringify(turns)
  db.prepare(
    "INSERT OR IGNORE INTO conversation_turns_left_out (turn_id) SELECT value FROM json_each(?)"
  ).run(ids)
  db.prepare(
    `DELETE FROM conversation_digests WHERE conversation_id IN (
       SELECT conversation_id FROM conversation_turns WHERE id IN (SELECT value FROM json_each(?)))`
  ).run(ids)
}

export function isLeftOut(db: DatabaseSync, turn: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM conversation_turns_left_out WHERE turn_id = ?")
      .get(turn) !== undefined
  )
}
