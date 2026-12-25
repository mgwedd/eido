import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import { routinesProblem, validateGateRoutinesValue } from "@eido/schemas"
import type {
  GateRoutine,
  GateRoutineInForce,
  GateRoutineList,
  GateRoutinesValue,
} from "@eido/schemas"
import { controlTransaction } from "../control-checkpoint"
import { storeNarrowing } from "../narrowing"
import { letGoChanged } from "./record"
import { takeSuggested } from "./suggestions"
import {
  ROUTINES_TARGET,
  routinesHash,
  RoutinesInvalid,
  routinesState,
  shaped,
} from "./table"
import { unsendable, wordsProblem } from "./words"

// The owner's change to their routines (ADR 0026). Only their session makes one, and it takes a tap:
// a routine has no access of its own, the rules the owner signed decide each step when it runs, and
// each email waits for the passkey whatever they say (run.ts).

/** The routines in force are no longer the ones a change was made from. */
export class RoutinesStale extends Error {
  constructor() {
    super("your routines changed since you opened them")
    this.name = "RoutinesStale"
  }
}

/** A list as the owner sends it. */
function sentList(value: unknown): GateRoutinesValue {
  const list = shaped(validateGateRoutinesValue(value))
  const problem =
    routinesProblem(list.routines) ??
    list.routines.map(wordsProblem).find((found) => found !== undefined)
  if (problem !== undefined) throw new RoutinesInvalid(problem)
  return list
}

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
    storeNarrowing(db, ROUTINES_TARGET, list)
    // What waits from a routine that is gone or does something else no longer stands, and a
    // suggestion the owner turned on is no longer one.
    letGoChanged(db, next.routines)
    takeSuggested(db, next.routines, now)
  })
}
