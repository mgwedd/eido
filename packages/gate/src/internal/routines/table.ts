import type { DatabaseSync } from "node:sqlite"
import {
  FIRST_ROUTINES,
  routinesProblem,
  validateGateRoutinesValue,
} from "@eido/schemas"
import type {
  GateRoutine,
  GateRoutineInForce,
  GateRoutinesValue,
} from "@eido/schemas"
import { canonicalize, payloadHash } from "../canonical"
import {
  ControlStateError,
  controlTransaction,
  withControlView,
} from "../control-checkpoint"
import {
  NarrowingUnverified,
  storedNarrowing,
  storeNarrowing,
} from "../narrowing"
import { letGoChanged } from "./record"
import { takeSuggested } from "./suggestions"
import { unsendable, wordsProblem } from "./words"

// The owner's routines as the gate holds them (ADR 0026): the whole list, in one row the protected
// record covers. Only the owner's session stores one, and it takes a tap: a routine has no access
// of its own, the rules the owner signed decide each step when it runs, and each email waits for
// the passkey whatever they say (run.ts). Until the owner saves a list, and while a stored one does
// not verify, eido's own first routines are in force and nothing else.

const TARGET = "routines"

/** The routines in force are no longer the ones a change was made from. */
export class RoutinesStale extends Error {
  constructor() {
    super("your routines changed since you opened them")
    this.name = "RoutinesStale"
  }
}

/** A list the gate refuses to store. The message is safe to show the owner. */
export class RoutinesInvalid extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RoutinesInvalid"
  }
}

/** Long before any eido ran, so an update on a day still makes that day's brief. */
const FIRST_SINCE = "2020-01-01T00:00:00.000Z"

export type RoutinesState = {
  /** Whether the stored routines are the ones the owner saved. */
  verified: boolean
  routines: readonly GateRoutineInForce[]
}

const FIRST: readonly GateRoutineInForce[] = FIRST_ROUTINES.map((routine) => ({
  routine,
  since: FIRST_SINCE,
}))

function checked(value: unknown): GateRoutinesValue {
  const parsed = validateGateRoutinesValue(value)
  if (!parsed.ok)
    throw new RoutinesInvalid(parsed.errors.slice(0, 3).join("; "))
  const { routines } = parsed.value
  const problem =
    routinesProblem(routines) ??
    routines.map(wordsProblem).find((found) => found !== undefined)
  if (problem !== undefined) throw new RoutinesInvalid(problem)
  return parsed.value
}

/** When each routine in force began to count. */
function sinceOf(db: DatabaseSync): (id: string) => string {
  const kept = new Map(
    db
      .prepare("SELECT routine_id, since FROM routine_since")
      .all()
      .map((row) => [String(row["routine_id"]), String(row["since"])])
  )
  // A row that went missing must not let anything from before the last change start a routine.
  const saved = String(
    db
      .prepare(
        "SELECT ts FROM audit_log WHERE seq = (SELECT audit_seq FROM control_narrowed WHERE target = ?)"
      )
      .get(TARGET)?.["ts"]
  )
  return (id) => kept.get(id) ?? saved
}

/** The routines in force. Never throws for a list that does not verify: that one counts for nothing. */
export function routinesState(db: DatabaseSync): RoutinesState {
  try {
    return withControlView(db, () => {
      const stored = storedNarrowing(db, TARGET)
      if (stored === undefined) return { verified: true, routines: FIRST }
      const { routines } = checked(stored)
      const since = sinceOf(db)
      return {
        verified: true,
        routines: routines.map((routine) => ({
          routine,
          since: since(routine.id),
        })),
      }
    })
  } catch (error) {
    if (
      error instanceof ControlStateError ||
      error instanceof NarrowingUnverified ||
      error instanceof RoutinesInvalid
    )
      return { verified: false, routines: FIRST }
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

/** Stores the owner's whole list in place of the one it was made from. */
export async function saveRoutines(
  db: DatabaseSync,
  value: unknown
): Promise<void> {
  const next = checked(value)
  const garbled = await unsendable(next.routines)
  if (garbled !== undefined)
    throw new RoutinesInvalid(
      `${garbled}: Gmail would not send this email exactly as written; use simpler characters or shorter lines`
    )
  controlTransaction(db, "narrowing", () => {
    const { routines: before } = routinesState(db)
    if (next.replaces !== routinesHash(before)) throw new RoutinesStale()
    storeNarrowing(db, TARGET, next)
    settle(db, before, next.routines)
  })
}
