import type { DatabaseSync } from "node:sqlite"
import { FIRST_ROUTINES } from "@eido/schemas"
import type { GateRoutineInForce } from "@eido/schemas"
import { keepList, readList } from "./store"
import type { RoutineGate } from "./types"

/** The first routines count from before eido, so one is made on the first day too. */
const FIRST_SINCE = "2026-01-01T00:00:00.000Z"

export interface RoutinesInForce {
  routines: readonly GateRoutineInForce[]
  /** The gate gave them just now. */
  live: boolean
}

/**
 * The routines the owner saved, as the gate gives them. While it does not answer, or cannot say what
 * the owner saved, they are the last ones it gave, and before it ever did, the morning brief: a gate that is down keeps no brief from
 * being made. Nothing here lets a routine do more: the gate checks each change again.
 */
export async function routinesInForce(
  db: DatabaseSync,
  gate: Pick<RoutineGate, "list">
): Promise<RoutinesInForce> {
  let routines: GateRoutineInForce[]
  try {
    routines = await gate.list()
  } catch {
    return {
      live: false,
      routines:
        readList(db) ??
        FIRST_ROUTINES.map((routine) => ({
          routine,
          since: FIRST_SINCE,
          endsSince: FIRST_SINCE,
        })),
    }
  }
  await keepList(db, routines)
  return { routines, live: true }
}
