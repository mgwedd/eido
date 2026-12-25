import type { DatabaseSync } from "node:sqlite"
import {
  parseSlot,
  stepInWords,
  validateGateRoutine,
  validateGateRoutineList,
  validateRoutineWhy,
} from "@eido/schemas"
import type {
  CoreApiRoutineRun,
  GateRoutine,
  GateRoutineInForce,
  RoutineWhy,
} from "@eido/schemas"
import { writeQueueFor } from "../db/write-queue"

// The runs of the owner's routines, in eido-data.db. Every write goes through the connection's
// write queue, and what belongs together is one transaction.

type Row = Record<string, unknown>

/** Why a run never began. */
type LeftOut = NonNullable<CoreApiRoutineRun["leftOut"]>

export interface StepResult {
  outcome: CoreApiRoutineRun["steps"][number]["outcome"]
  why?: RoutineWhy
  answer?: string
  documentIds?: string[]
}

/** A run that is not finished, with the routine as it was when the run began. */
export interface Run {
  routine: GateRoutine
  slot: string
  at: Date
  /** What became of the steps that are finished, by their place. */
  results: ReadonlyMap<number, StepResult>
}

/** A run to write down. */
type NewRun = {
  routine: GateRoutine
  slot: string
  at: Date
  late?: boolean
} & (
  | { state: "running" | "done"; leftOut?: never }
  | { state: "skipped"; leftOut: LeftOut }
)

const string = (row: Row, key: string): string | undefined =>
  typeof row[key] === "string" ? row[key] : undefined

/** `work` in the connection's write queue, as one transaction. */
export function inTransaction<T>(db: DatabaseSync, work: () => T): Promise<T> {
  return writeQueueFor(db).run(() => {
    db.exec("SAVEPOINT routines")
    try {
      const result = work()
      db.exec("RELEASE routines")
      return result
    } catch (error) {
      db.exec("ROLLBACK TO routines")
      db.exec("RELEASE routines")
      throw error
    }
  })
}

/** The last list the gate gave, or undefined when there is none that can be read. */
export function readList(db: DatabaseSync): GateRoutineInForce[] | undefined {
  const row = db
    .prepare("SELECT routines_json FROM routine_list WHERE id = 1")
    .get()
  if (row === undefined) return undefined
  const checked = validateGateRoutineList(
    JSON.parse(String(row["routines_json"]))
  )
  return checked.ok ? checked.value.routines : undefined
}

/** Keeps the list the gate gave. The same list writes nothing. */
export async function keepList(
  db: DatabaseSync,
  routines: readonly GateRoutineInForce[]
): Promise<void> {
  const json = JSON.stringify({ routines })
  const kept = db
    .prepare("SELECT routines_json FROM routine_list WHERE id = 1")
    .get()?.["routines_json"]
  if (kept === json) return
  await writeQueueFor(db).run(() =>
    db
      .prepare(
        `INSERT INTO routine_list (id, routines_json) VALUES (1, ?)
         ON CONFLICT (id) DO UPDATE SET routines_json = excluded.routines_json`
      )
      .run(json)
  )
}

/** Writes a run down unless its slot has one. Call it inside `inTransaction`. */
export function insertRun(db: DatabaseSync, run: NewRun): void {
  const { routine, slot, at, state, leftOut, late = false } = run
  db.prepare(
    `INSERT OR IGNORE INTO routine_runs (routine_id, slot, state, at, late, left_out, routine_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    routine.id,
    slot,
    state,
    at.toISOString(),
    late ? 1 : 0,
    leftOut ?? null,
    JSON.stringify(routine)
  )
}

export const hasRun = (db: DatabaseSync, id: string, slot: string): boolean =>
  db
    .prepare("SELECT 1 FROM routine_runs WHERE routine_id = ? AND slot = ?")
    .get(id, slot) !== undefined

/**
 * The newest date that a routine with a time has run on by now, or was skipped on. A run from later
 * than now was written while the clock was ahead, and holds no date before its own up.
 */
function newestDate(
  db: DatabaseSync,
  id: string,
  now: Date
): string | undefined {
  const row = db
    .prepare(
      `SELECT max(slot) AS slot FROM routine_runs
       WHERE routine_id = ? AND slot GLOB '[0-9]*' AND at <= ?`
    )
    .get(id, now.toISOString())
  return row === undefined ? undefined : string(row, "slot")
}

/** Whether a routine with a time will not run on a date any more, because it did or a later one came. */
export function datePassed(
  db: DatabaseSync,
  id: string,
  date: string,
  now: Date
): boolean {
  const newest = newestDate(db, id, now)
  return (newest !== undefined && newest >= date) || hasRun(db, id, date)
}

/** Whether a run has to make way for one of a later date. */
export function outOfDate(
  db: DatabaseSync,
  { routine, slot }: Run,
  now: Date
): boolean {
  const newest = newestDate(db, routine.id, now)
  return (
    parseSlot(slot).type === "time" && newest !== undefined && newest > slot
  )
}

/** How often it has run since then: a skipped run is none. */
export function countRuns(db: DatabaseSync, id: string, since: Date): number {
  return Number(
    db
      .prepare(
        `SELECT count(*) AS n FROM routine_runs
         WHERE routine_id = ? AND at >= ? AND state <> 'skipped'`
      )
      .get(id, since.toISOString())?.["n"]
  )
}

/**
 * Its runs that count for the time since then: those still open, and those done since. The gate
 * counts a run from when it proposed something, so one that waited long counts later than it began,
 * and the gate never has more of them than there are here. One done later than now was so while the
 * clock was ahead, and uses up no day that is still to come.
 */
export const busySlots = (
  db: DatabaseSync,
  id: string,
  since: Date,
  now: Date
): string[] =>
  db
    .prepare(
      `SELECT slot FROM routine_runs WHERE routine_id = ?
       AND (state = 'running' OR (state = 'done' AND coalesce(done_at, at) BETWEEN ? AND ?))`
    )
    .all(id, since.toISOString(), now.toISOString())
    .map((row) => String(row["slot"]))

function resultOf(row: Row): StepResult | undefined {
  const outcome = string(row, "outcome")
  if (
    outcome !== "done" &&
    outcome !== "proposed" &&
    outcome !== "nothing" &&
    outcome !== "not_run"
  )
    return undefined
  const why = validateRoutineWhy(row["why"])
  const answer = string(row, "answer")
  const documents: unknown = JSON.parse(string(row, "documents_json") ?? "[]")
  const documentIds = Array.isArray(documents)
    ? documents.filter((id): id is string => typeof id === "string")
    : []
  return {
    outcome,
    ...(why.ok ? { why: why.value } : {}),
    ...(answer === undefined ? {} : { answer }),
    ...(documentIds.length === 0 ? {} : { documentIds }),
  }
}

function resultsOf(db: DatabaseSync, id: string, slot: string) {
  const results = new Map<number, StepResult>()
  for (const row of db
    .prepare(
      "SELECT * FROM routine_run_steps WHERE routine_id = ? AND slot = ? ORDER BY step"
    )
    .all(id, slot)) {
    const result = resultOf(row)
    if (result !== undefined) results.set(Number(row["step"]), result)
  }
  return results
}

/** Every run that is not finished, oldest first. */
export function openRuns(db: DatabaseSync): Run[] {
  return db
    .prepare(
      "SELECT * FROM routine_runs WHERE state = 'running' ORDER BY at, rowid"
    )
    .all()
    .flatMap((row) => {
      const routine = validateGateRoutine(
        JSON.parse(String(row["routine_json"]))
      )
      if (!routine.ok) return []
      const slot = String(row["slot"])
      return {
        routine: routine.value,
        slot,
        at: new Date(String(row["at"])),
        results: resultsOf(db, routine.value.id, slot),
      }
    })
}

/** Writes down that a step is being tried, and says how often it has been by now. */
export function beginStep(
  db: DatabaseSync,
  id: string,
  slot: string,
  step: number
): Promise<number> {
  return writeQueueFor(db).run(() =>
    Number(
      db
        .prepare(
          `INSERT INTO routine_run_steps (routine_id, slot, step, tries) VALUES (?, ?, ?, 1)
           ON CONFLICT (routine_id, slot, step) DO UPDATE SET tries = tries + 1
           RETURNING tries`
        )
        .get(id, slot, step)?.["tries"]
    )
  )
}

/** Why a step that was begun has no outcome yet, and whether that was a try of it. */
export async function noteWait(
  db: DatabaseSync,
  id: string,
  slot: string,
  step: number,
  { why, counts }: { why: RoutineWhy; counts: boolean }
): Promise<void> {
  await writeQueueFor(db).run(() =>
    db
      .prepare(
        `UPDATE routine_run_steps SET why = ?, tries = tries - ?
         WHERE routine_id = ? AND slot = ? AND step = ?`
      )
      .run(why, counts ? 0 : 1, id, slot, step)
  )
}

function putResult(
  db: DatabaseSync,
  id: string,
  slot: string,
  step: number,
  { outcome, why, answer, documentIds }: StepResult
): void {
  db.prepare(
    `INSERT INTO routine_run_steps (routine_id, slot, step, outcome, why, answer, documents_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (routine_id, slot, step) DO UPDATE SET outcome = excluded.outcome,
       why = excluded.why, answer = excluded.answer, documents_json = excluded.documents_json`
  ).run(
    id,
    slot,
    step,
    outcome,
    why ?? null,
    answer ?? null,
    documentIds === undefined ? null : JSON.stringify(documentIds)
  )
}

export async function endStep(
  db: DatabaseSync,
  id: string,
  slot: string,
  step: number,
  result: StepResult
): Promise<void> {
  await writeQueueFor(db).run(() => putResult(db, id, slot, step, result))
}

export async function endRun(
  db: DatabaseSync,
  id: string,
  slot: string,
  at: Date
): Promise<void> {
  await writeQueueFor(db).run(() =>
    db
      .prepare(
        "UPDATE routine_runs SET state = 'done', done_at = ? WHERE routine_id = ? AND slot = ?"
      )
      .run(at.toISOString(), id, slot)
  )
}

const SKIP =
  "UPDATE routine_runs SET state = 'skipped', left_out = ? WHERE routine_id = ? AND slot = ?"

export async function skipRun(
  db: DatabaseSync,
  id: string,
  slot: string,
  leftOut: LeftOut
): Promise<void> {
  await writeQueueFor(db).run(() => db.prepare(SKIP).run(leftOut, id, slot))
}

/**
 * Puts an end to a run that a later date has overtaken. One that never began is skipped. Of one that
 * did, what is missing was not run, for the reason it still waited or because eido stopped in the
 * middle: then the answer is what became of every step, which the owner is still to be told.
 */
export function letGo(
  db: DatabaseSync,
  { routine, slot, results }: Run
): Promise<Run["results"] | undefined> {
  const { id, steps } = routine
  return inTransaction(db, () => {
    const begun = db
      .prepare(
        "SELECT outcome, why FROM routine_run_steps WHERE routine_id = ? AND slot = ?"
      )
      .all(id, slot)
    if (begun.length === 0) {
      db.prepare(SKIP).run("newer", id, slot)
      return undefined
    }
    const waited = validateRoutineWhy(
      begun.find((row) => row["outcome"] === null)?.["why"]
    )
    const missed: StepResult = {
      outcome: "not_run",
      why: waited.ok ? waited.value : "failed",
    }
    for (const step of steps.keys())
      if (!results.has(step)) putResult(db, id, slot, step, missed)
    return resultsOf(db, id, slot)
  })
}

export interface Watch {
  /** The last document that needs no second look. */
  scanned: number
  /** When the routine was seen to have ended. */
  endedAt?: string
}

/** How far the mail was looked through for a routine that counts from `since`. */
export function readWatch(db: DatabaseSync, id: string, since: string): Watch {
  const row = db
    .prepare("SELECT * FROM routine_watch WHERE routine_id = ? AND since = ?")
    .get(id, since)
  if (row === undefined) return { scanned: 0 }
  const endedAt = string(row, "ended_at")
  return {
    scanned: Number(row["scanned"]),
    ...(endedAt === undefined ? {} : { endedAt }),
  }
}

/** Call it inside `inTransaction`, with the runs that were found. */
export function writeWatch(
  db: DatabaseSync,
  id: string,
  since: string,
  { scanned, endedAt }: Watch
): void {
  db.prepare(
    `INSERT INTO routine_watch (routine_id, since, scanned, ended_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (routine_id) DO UPDATE SET since = excluded.since,
       scanned = excluded.scanned, ended_at = excluded.ended_at`
  ).run(id, since, scanned, endedAt ?? null)
}

/** How a routine stands under the times it has now. */
export interface Standing extends Watch {
  /** From when on things start it. */
  begins: Date
}

/**
 * How a routine stands. Things start it from when it was turned on. When the owner gave it another
 * end after it had ended, they do from that change on: what came in between starts nothing. An end
 * from before the change is none any more.
 */
export function standingOf(
  db: DatabaseSync,
  entry: GateRoutineInForce
): Standing {
  const row = db
    .prepare("SELECT since, ended_at FROM routine_watch WHERE routine_id = ?")
    .get(entry.routine.id)
  const since = new Date(entry.since)
  const begun = new Date(String(row?.["since"]))
  if (!(begun >= since)) return { begins: since, scanned: 0 }
  const changed = new Date(entry.endsSince)
  const endedAt = row === undefined ? undefined : string(row, "ended_at")
  return endedAt !== undefined && new Date(endedAt) < changed
    ? { begins: changed, scanned: 0 }
    : {
        begins: begun,
        ...readWatch(db, entry.routine.id, begun.toISOString()),
      }
}

/** Whether a mail ended a routine. */
export const endedByMail = (
  db: DatabaseSync,
  entry: GateRoutineInForce
): boolean =>
  entry.routine.ends?.type === "mail" &&
  standingOf(db, entry).endedAt !== undefined

/** Whether the owner was told since then, and by now, that more came than the routine may run for. */
export const toldSince = (
  db: DatabaseSync,
  id: string,
  since: Date,
  now: Date
): boolean =>
  db
    .prepare(
      "SELECT 1 FROM routine_watch WHERE routine_id = ? AND told_at BETWEEN ? AND ?"
    )
    .get(id, since.toISOString(), now.toISOString()) !== undefined

export async function writeTold(
  db: DatabaseSync,
  id: string,
  since: Date,
  at: Date
): Promise<void> {
  await writeQueueFor(db).run(() =>
    db
      .prepare(
        `INSERT INTO routine_watch (routine_id, since, told_at) VALUES (?, ?, ?)
         ON CONFLICT (routine_id) DO UPDATE SET told_at = excluded.told_at`
      )
      .run(id, since.toISOString(), at.toISOString())
  )
}

/** How many of its last runs a routine shows. */
const HISTORY = 12

export function history(db: DatabaseSync, id: string): CoreApiRoutineRun[] {
  return db
    .prepare(
      "SELECT * FROM routine_runs WHERE routine_id = ? ORDER BY at DESC, rowid DESC LIMIT ?"
    )
    .all(id, HISTORY)
    .flatMap((row): CoreApiRoutineRun[] => {
      const { state, left_out: leftOut } = row
      const routine = validateGateRoutine(
        JSON.parse(String(row["routine_json"]))
      )
      if (
        !routine.ok ||
        (state !== "running" && state !== "done" && state !== "skipped")
      )
        return []
      const slot = String(row["slot"])
      const results = resultsOf(db, id, slot)
      return [
        {
          slot,
          at: String(row["at"]),
          state,
          ...(leftOut === "asleep" || leftOut === "ended" || leftOut === "newer"
            ? { leftOut }
            : {}),
          ...(row["late"] === 1 ? { late: true } : {}),
          steps: routine.value.steps.flatMap((step, place) => {
            const result = results.get(place)
            return result === undefined
              ? []
              : [{ do: step.do, words: stepInWords(step), ...result }]
          }),
        },
      ]
    })
}
