import type { DatabaseSync } from "node:sqlite"
import type {
  GateIntentRoutine,
  GateRoutine,
  GateRoutineProposal,
  GateLapseReason,
} from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { EIDO } from "../decisions/places"
import { decidePending, intentSummary, lastReason, latestOf } from "../intents"
import { findRequestKey } from "../request-keys"
import type { RequestKey } from "../request-keys"
import { proposedBehind, stepsHash } from "./behind"
import type { Proposed } from "./behind"

// What routines proposed (ADR 0026): one row for each step of a run that became an intent. It is
// what makes a step propose once, what an approval's card is told about the routine behind it, and
// what a routine still has waiting when it runs again, changes or goes.

/** One step of one run. */
type RoutineStepKey = { routineId: string; slot: string; step: number }

/**
 * Whose the request keys of the steps are: no party's, so that no key that core or an assistant
 * chooses names one. A party's id holds no space.
 */
const STEP_KEYS = "routine steps"

/** The request key of a step of a run (`request-keys.ts`): asked for twice, it is the same proposal. */
export function routineRequestKey({
  routineId,
  slot,
  step,
}: RoutineStepKey): RequestKey {
  const call = payloadHash({ routineId, slot, step })
  return { of: STEP_KEYS, key: call, call }
}

/** The intent this step of this run proposed, with the hash of the steps it came from, or undefined. */
export function proposedFor(
  db: DatabaseSync,
  key: RequestKey
): { id: string; stepsHash: string } | undefined {
  const found = findRequestKey(db, EIDO, key)
  if (found === undefined || found === "other") return undefined
  const row = db
    .prepare("SELECT steps_hash FROM routine_intents WHERE intent_id = ?")
    .get(found.intentId)
  return { id: found.intentId, stepsHash: String(row?.["steps_hash"]) }
}

/** Records what a step of a run proposed. The caller holds the transaction that stored the intent. */
export function recordProposed(
  db: DatabaseSync,
  routine: GateRoutine,
  run: { slot: string; step: number; subject: string | null; intentId: string },
  now: Date
): void {
  db.prepare(
    "INSERT INTO routine_intents (intent_id, routine_id, name, slot, step, subject, steps_hash, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(
    run.intentId,
    routine.id,
    routine.name,
    run.slot,
    run.step,
    run.subject,
    stepsHash(routine),
    now.toISOString()
  )
  append(db, {
    actor: "data-plane",
    action: "routine.proposed",
    target: run.intentId,
    detailHash: payloadHash({
      request_key: routineRequestKey({ routineId: routine.id, ...run }).key,
      steps_hash: stepsHash(routine),
    }),
  })
}

/**
 * The latest local date that this routine proposed anything for by now, or undefined. What is from
 * later than now was proposed while the clock was ahead, and holds no date before its own up.
 */
export function newestDate(
  db: DatabaseSync,
  routineId: string,
  now: Date
): string | undefined {
  const slot = db
    .prepare(
      "SELECT MAX(slot) AS slot FROM routine_intents WHERE routine_id = ? AND slot NOT LIKE '%:%' AND at <= ?"
    )
    .get(routineId, now.toISOString())?.["slot"]
  return typeof slot === "string" ? slot : undefined
}

/** Whether this run of a routine proposed anything. */
export const hasProposed = (
  db: DatabaseSync,
  routineId: string,
  slot: string
): boolean =>
  db
    .prepare("SELECT 1 FROM routine_intents WHERE routine_id = ? AND slot = ?")
    .get(routineId, slot) !== undefined

/**
 * How many runs of this routine other than `slot` proposed something since `since`: all of them, or
 * those up to `until`, which leaves out what was proposed while the clock was ahead.
 */
export function otherRunsSince(
  db: DatabaseSync,
  routineId: string,
  slot: string,
  since: Date,
  until?: Date
): number {
  return Number(
    db
      .prepare(
        "SELECT COUNT(DISTINCT slot) AS runs FROM routine_intents WHERE routine_id = ? AND slot <> ? AND at >= ? AND at <= coalesce(?, at)"
      )
      .get(
        routineId,
        slot,
        since.toISOString(),
        until?.toISOString() ?? null
      )?.["runs"]
  )
}

/** Lets go of every waiting change of a routine that `ends` picks, the owner's edits included. */
function letGo(
  db: DatabaseSync,
  reason: GateLapseReason,
  ends: (proposed: Proposed) => boolean
): void {
  for (const row of db
    .prepare("SELECT id FROM intents WHERE state = 'pending'")
    .all()) {
    const id = String(row["id"])
    const proposed = proposedBehind(db, id)
    if (proposed !== undefined && ends(proposed))
      decidePending(db, id, "rejected", "system", { reason })
  }
}

/**
 * Lets go of what earlier runs of this step still have waiting about the same thing. Runs in the
 * transaction that stores the new one, so the owner never has two of them to answer.
 */
export function lapseEarlier(
  db: DatabaseSync,
  routineId: string,
  step: number,
  subject: string | null
): void {
  letGo(
    db,
    "lapsed_replaced",
    (earlier) =>
      earlier.routineId === routineId &&
      earlier.step === step &&
      earlier.subject === subject
  )
}

/**
 * Lets go of what waits from a routine that is gone or does something else now. A paused one keeps
 * what it has waiting. Runs in the transaction that changes the routines.
 */
export function letGoChanged(
  db: DatabaseSync,
  routines: readonly GateRoutine[]
): void {
  const standing = new Map(
    routines.map((routine) => [routine.id, stepsHash(routine)])
  )
  letGo(
    db,
    "lapsed_routine_changed",
    (proposed) => standing.get(proposed.routineId) !== proposed.stepsHash
  )
}

/** When an intent was carried out, or undefined. */
function carriedOut(db: DatabaseSync, intentId: string): string | undefined {
  const at = db
    .prepare(
      `SELECT a.ts FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq
       WHERE e.intent_id = ? AND e.from_state = 'approved' AND e.to_state = 'executed'`
    )
    .get(intentId)?.["ts"]
  return typeof at === "string" ? at : undefined
}

/**
 * The routine behind an intent, also when it is an edit of what the routine proposed. When the last
 * one was carried out is told only of one that the same steps made: "last on the 1st" reads as
 * "this, again". Of one from before the owner changed the steps, only that they did.
 */
export function routineOf(
  db: DatabaseSync,
  intentId: string
): GateIntentRoutine | undefined {
  const proposed = proposedBehind(db, intentId)
  if (proposed === undefined) return undefined
  const { routineId, name, step, place } = proposed
  const routine = { id: routineId, name }
  let changed = false
  for (const earlier of db
    .prepare(
      "SELECT intent_id, steps_hash FROM routine_intents WHERE routine_id = ? AND step = ? AND rowid < ? ORDER BY rowid DESC"
    )
    .iterate(routineId, step, place)) {
    const same = earlier["steps_hash"] === proposed.stepsHash
    if (changed && !same) continue
    const at = carriedOut(db, latestOf(db, String(earlier["intent_id"])).id)
    if (at === undefined) continue
    if (same) return { ...routine, last: at }
    changed = true
  }
  return changed ? { ...routine, changed } : routine
}

/** The most changes the routines view carries; the newest win. */
const MOST_PROPOSALS = 500

/** What became of what the routines proposed, newest first. No payload. */
export function routineProposals(db: DatabaseSync): GateRoutineProposal[] {
  return db
    .prepare(
      "SELECT intent_id, routine_id, slot, step, at FROM routine_intents ORDER BY rowid DESC LIMIT ?"
    )
    .all(MOST_PROPOSALS)
    .flatMap((row) => {
      const intentId = latestOf(db, String(row["intent_id"])).id
      const intent = intentSummary(db, intentId)
      if (intent === undefined) return []
      const reason = lastReason(db, intentId)
      return [
        {
          routineId: String(row["routine_id"]),
          slot: String(row["slot"]),
          step: Number(row["step"]),
          intentId,
          kind: intent.kind,
          state: intent.state,
          ...(reason !== null && /^[a-z0-9_]{1,64}$/.test(reason)
            ? { reason }
            : {}),
          at: String(row["at"]),
        },
      ]
    })
}
