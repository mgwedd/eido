import type { DatabaseSync } from "node:sqlite"
import type { GateRoutine } from "@eido/schemas"
import { payloadHash } from "../canonical"
import { routinesState } from "./table"

// What a routine proposed that an intent is, and whether it still stands (ADR 0026). Apart from
// record.ts, since intents.ts asks it before it puts one up again.

/** What a routine's waiting changes were made by: other steps, and they no longer stand. */
export const stepsHash = (routine: GateRoutine): string =>
  payloadHash(routine.steps)

/** What a routine proposed. */
export type Proposed = {
  intentId: string
  /** Its place in the order in which they were proposed. */
  place: number
  routineId: string
  name: string
  step: number
  subject: string | null
  stepsHash: string
}

/** What a routine proposed that this intent is, or is an edit of. */
export function proposedBehind(
  db: DatabaseSync,
  intentId: string
): Proposed | undefined {
  const row = db
    .prepare(
      `WITH RECURSIVE made (id) AS (
         SELECT ? UNION
         SELECT coalesce(i.edited_from, r.original_id) FROM made m
         JOIN intents i ON i.id = m.id
         LEFT JOIN altered_resends r ON r.intent_id = i.id
         WHERE coalesce(i.edited_from, r.original_id) IS NOT NULL)
       SELECT p.intent_id, p.rowid AS place, p.routine_id, p.name, p.step, p.subject, p.steps_hash
       FROM made m JOIN routine_intents p ON p.intent_id = m.id`
    )
    .get(intentId)
  return row === undefined
    ? undefined
    : {
        intentId: String(row["intent_id"]),
        place: Number(row["place"]),
        routineId: String(row["routine_id"]),
        name: String(row["name"]),
        step: Number(row["step"]),
        subject: typeof row["subject"] === "string" ? row["subject"] : null,
        stepsHash: String(row["steps_hash"]),
      }
}

/**
 * Why nobody needs what a routine proposed any more: a run after it proposed the same step about the
 * same thing, or the routine is gone or does something else now. One that is paused or has ended
 * keeps the last it proposed.
 */
export function outdated(
  db: DatabaseSync,
  { place, routineId, step, subject, stepsHash: from }: Proposed
): "newer" | "changed" | undefined {
  const held = routinesState(db).routines.find(
    ({ routine }) => routine.id === routineId
  )
  if (held === undefined || stepsHash(held.routine) !== from) return "changed"
  return db
    .prepare(
      "SELECT 1 FROM routine_intents WHERE routine_id = ? AND step = ? AND subject IS ? AND rowid > ?"
    )
    .get(routineId, step, subject, place) === undefined
    ? undefined
    : "newer"
}
