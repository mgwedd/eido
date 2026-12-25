import type { DatabaseSync } from "node:sqlite"
import {
  FIRST_ROUTINES,
  routinesProblem,
  validateGateRoutineList,
} from "@eido/schemas"
import type {
  GateRoutine,
  GateRoutineInForce,
  GateRoutineList,
  ValidationResult,
} from "@eido/schemas"
import { payloadHash } from "../canonical"
import { ControlStateError, withControlView } from "../control-checkpoint"
import { NarrowingUnverified, storedNarrowing } from "../narrowing"
import { wordsProblem } from "./words"

// The owner's routines as the gate holds them (ADR 0026): the whole list and since when each counts,
// in one row the protected record covers (save.ts). Until the owner saves a list, eido's own first
// routines are in force. A stored one that does not verify counts for nothing: the owner sees the
// first routines in its place, and core is given none.

/** The row of the list. */
export const ROUTINES_TARGET = "routines"

/** A list the gate refuses to store. The message is safe to show the owner. */
export class RoutinesInvalid extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RoutinesInvalid"
  }
}

/** The stored routines are not the ones the owner saved, or nobody can say now whether they are. */
export class RoutinesUnverified extends Error {
  constructor() {
    super("the routines cannot be verified now")
    this.name = "RoutinesUnverified"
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
  endsSince: FIRST_SINCE,
}))

export function shaped<T>(parsed: ValidationResult<T>): T {
  if (!parsed.ok)
    throw new RoutinesInvalid(parsed.errors.slice(0, 3).join("; "))
  return parsed.value
}

export function requireSound(routines: readonly GateRoutine[]): void {
  const problem =
    routinesProblem(routines) ??
    routines.map(wordsProblem).find((found) => found !== undefined)
  if (problem !== undefined) throw new RoutinesInvalid(problem)
}

/** A list as it is stored. */
function storedList(value: unknown): GateRoutineList {
  const list = shaped(validateGateRoutineList(value))
  requireSound(list.routines.map(({ routine }) => routine))
  return list
}

/** The routines in force. Never throws for a list that does not verify: that one counts for nothing. */
export function routinesState(db: DatabaseSync): RoutinesState {
  try {
    return withControlView(db, () => {
      const stored = storedNarrowing(db, ROUTINES_TARGET)
      if (stored === undefined) return { verified: true, routines: FIRST }
      return { verified: true, routines: storedList(stored).routines }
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

/**
 * The routines that core may run. A list that does not verify is no list to core, which goes on with
 * the one it had: its open runs wait, where one that no longer names their routine would end them.
 */
export function verifiedRoutines(
  db: DatabaseSync
): readonly GateRoutineInForce[] {
  const { verified, routines } = routinesState(db)
  if (!verified) throw new RoutinesUnverified()
  return routines
}

/** What a change names as the routines it replaces. */
export const routinesHash = (routines: readonly GateRoutineInForce[]): string =>
  payloadHash(routines.map(({ routine }) => routine))
