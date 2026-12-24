import type { DatabaseSync } from "node:sqlite"
import {
  FIRST_ROUTINES,
  onlyStops,
  routinesProblem,
  validateGateRoutinesValue,
} from "@eido/schemas"
import type {
  GateRoutine,
  GateRoutineInForce,
  GateRoutinesValue,
} from "@eido/schemas"
import { canonicalize, payloadHash } from "../canonical"
import { walkChainOnce } from "../audit"
import {
  ControlStateError,
  controlTransaction,
  withControlView,
} from "../control-checkpoint"
import { latestSignature, storeNarrowing } from "../narrowing"
import { OpensAccess, ownerTable, OwnerTableUnverified } from "../owner-table"
import { letGoChanged } from "./record"
import { takeSuggested } from "./suggestions"
import { wordsProblem } from "./words"

// The owner's routines as the gate holds them (ADR 0025): the whole list, signed with the passkey.
// Pausing or deleting one only ever stops things, so it takes a tap and is kept beside the signed
// list like any other narrowing (ADR 0023). Until the owner signs a list, and while a stored one
// does not verify, eido's own first routines are in force and nothing else.

const TARGET = "routines"

/** The routines in force are no longer the ones a change was made from. */
export class RoutinesStale extends Error {
  constructor() {
    super("your routines changed since you opened them")
    this.name = "RoutinesStale"
  }
}

/** Long before any eido ran, so an update on a day still makes that day's brief. */
const FIRST_SINCE = "2020-01-01T00:00:00.000Z"

export const routinesTable = ownerTable<GateRoutinesValue>({
  target: TARGET,
  table: "approved_routines",
  action: "routines.changed",
  name: "routines",
  validate: validateGateRoutinesValue,
  problem: ({ routines }) =>
    routinesProblem(routines) ??
    routines.map(wordsProblem).find((problem) => problem !== undefined),
  current: (db, { routines, replaces }) => {
    const before = routinesState(db).routines
    if (replaces !== routinesHash(before)) throw new RoutinesStale()
    settle(db, before, routines)
  },
  narrower: (before, after) => onlyStops(before.routines, after.routines),
  empty: { routines: [...FIRST_ROUTINES], replaces: "0".repeat(64) },
})

export type RoutinesState = {
  /** Whether the stored routines match what the owner signed and stopped. */
  verified: boolean
  routines: readonly GateRoutineInForce[]
}

const FIRST: RoutinesState = {
  verified: false,
  routines: FIRST_ROUTINES.map((routine) => ({ routine, since: FIRST_SINCE })),
}

/** When each routine in force began to count. */
function sinceOf(db: DatabaseSync): (id: string) => string {
  const kept = new Map(
    db
      .prepare("SELECT routine_id, since FROM routine_since")
      .all()
      .map((row) => [String(row["routine_id"]), String(row["since"])])
  )
  const signed = latestSignature(db, TARGET)
  // A row that went missing must not let anything from before the signature start a routine.
  const signedAt =
    signed === undefined
      ? FIRST_SINCE
      : String(
          db
            .prepare("SELECT used_at FROM control_approvals WHERE id = ?")
            .get(signed.id)?.["used_at"]
        )
  return (id) => kept.get(id) ?? signedAt
}

function verifiedRoutines(db: DatabaseSync): GateRoutineInForce[] {
  return withControlView(db, () =>
    walkChainOnce(db, () => {
      const { routines } = routinesTable.approved(db)
      const since = sinceOf(db)
      return routines.map((routine) => ({ routine, since: since(routine.id) }))
    })
  )
}

/** The routines in force. Never throws for a list that does not verify: that one counts for nothing. */
export function routinesState(db: DatabaseSync): RoutinesState {
  try {
    return { verified: true, routines: verifiedRoutines(db) }
  } catch (error) {
    if (
      error instanceof ControlStateError ||
      error instanceof OwnerTableUnverified
    )
      return FIRST
    throw error
  }
}

/** What a change names as the routines it replaces. */
export const routinesHash = (routines: readonly GateRoutineInForce[]): string =>
  payloadHash(routines.map(({ routine }) => routine))

/**
 * What changes with the list, in the transaction that stores it. A routine that is new, turned on
 * again or has another time or event counts from now, so nothing from before starts it. What waits
 * from one that is gone or does something else is let go, and a suggestion the owner turned on is
 * no longer one.
 */
function settle(
  db: DatabaseSync,
  before: readonly GateRoutineInForce[],
  after: readonly GateRoutine[]
): void {
  const now = new Date().toISOString()
  const known = new Map(before.map((held) => [held.routine.id, held]))
  const goesOn = (routine: GateRoutine): string => {
    const old = known.get(routine.id)
    return old !== undefined &&
      (old.routine.on || !routine.on) &&
      canonicalize(old.routine.when) === canonicalize(routine.when)
      ? old.since
      : now
  }
  db.prepare("DELETE FROM routine_since").run()
  const insert = db.prepare(
    "INSERT INTO routine_since (routine_id, since) VALUES (?, ?)"
  )
  for (const routine of after) insert.run(routine.id, goesOn(routine))
  letGoChanged(db, after)
  takeSuggested(db, after, now)
}

/**
 * Pauses or deletes routines, with no signature. Refused when anything in the list would do more
 * than it does now, and when the list in force cannot be verified.
 */
export function stopRoutines(db: DatabaseSync, value: unknown): void {
  const parsed = routinesTable.checked(value)
  const unchanged = payloadHash(parsed.routines) === parsed.replaces
  if (unchanged && routinesHash(verifiedRoutines(db)) === parsed.replaces)
    return
  controlTransaction(db, "narrowing", () => {
    const before = verifiedRoutines(db)
    if (parsed.replaces !== routinesHash(before)) throw new RoutinesStale()
    if (
      !onlyStops(
        before.map(({ routine }) => routine),
        parsed.routines
      )
    )
      throw new OpensAccess("routines")
    storeNarrowing(db, TARGET, parsed)
    settle(db, before, parsed.routines)
  })
}
