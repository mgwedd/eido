import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import {
  FIRST_ROUTINES,
  routinesProblem,
  validateGateRoutineList,
  validateGateRoutinesValue,
} from "@eido/schemas"
import type {
  GateRoutine,
  GateRoutineInForce,
  GateRoutineList,
  GateRoutinesValue,
  ValidationResult,
} from "@eido/schemas"
import { payloadHash } from "../canonical"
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

// The owner's routines as the gate holds them (ADR 0026): the whole list and since when each counts,
// in one row the protected record covers. Only the owner's session stores one, and it takes a tap: a
// routine has no access of its own, the rules the owner signed decide each step when it runs, and
// each email waits for the passkey whatever they say (run.ts). Until the owner saves a list, eido's
// own first routines are in force. A stored one that does not verify counts for nothing: the owner
// sees the first routines in its place, and core is given none.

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

function shaped<T>(parsed: ValidationResult<T>): T {
  if (!parsed.ok)
    throw new RoutinesInvalid(parsed.errors.slice(0, 3).join("; "))
  return parsed.value
}

function requireSound(routines: readonly GateRoutine[]): void {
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

/** A list as the owner sends it. */
function sentList(value: unknown): GateRoutinesValue {
  const list = shaped(validateGateRoutinesValue(value))
  requireSound(list.routines)
  return list
}

/** The routines in force. Never throws for a list that does not verify: that one counts for nothing. */
export function routinesState(db: DatabaseSync): RoutinesState {
  try {
    return withControlView(db, () => {
      const stored = storedNarrowing(db, TARGET)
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

/**
 * The list with the times from which each routine counts. One that is new, turned on again or has
 * another time or event counts from now, and so does its end: nothing from before starts or ends
 * it. Another end alone counts from now and leaves the rest as it was.
 */
function withTimes(
  before: readonly GateRoutineInForce[],
  after: readonly GateRoutine[],
  now: string
): GateRoutineInForce[] {
  const known = new Map(before.map((held) => [held.routine.id, held]))
  return after.map((routine) => {
    const old = known.get(routine.id)
    const goesOn =
      old !== undefined &&
      (old.routine.on || !routine.on) &&
      isDeepStrictEqual(old.routine.when, routine.when)
    if (!goesOn) return { routine, since: now, endsSince: now }
    const { since } = old
    return {
      routine,
      since,
      endsSince: isDeepStrictEqual(old.routine.ends, routine.ends)
        ? old.endsSince
        : now,
    }
  })
}

/** Stores the owner's whole list in place of the one it was made from. */
export async function saveRoutines(
  db: DatabaseSync,
  value: unknown
): Promise<void> {
  const next = sentList(value)
  const garbled = await unsendable(next.routines)
  if (garbled !== undefined)
    throw new RoutinesInvalid(
      `${garbled}: Gmail would not send this email exactly as written; use simpler characters or shorter lines`
    )
  controlTransaction(db, "narrowing", () => {
    const { routines: before } = routinesState(db)
    if (next.replaces !== routinesHash(before)) throw new RoutinesStale()
    const now = new Date().toISOString()
    const list: GateRoutineList = {
      routines: withTimes(before, next.routines, now),
    }
    storeNarrowing(db, TARGET, list)
    // What waits from a routine that is gone or does something else no longer stands, and a
    // suggestion the owner turned on is no longer one.
    letGoChanged(db, next.routines)
    takeSuggested(db, next.routines, now)
  })
}
