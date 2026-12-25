import type { DatabaseSync } from "node:sqlite"
import { endedBy, localParts, nextRun } from "@eido/schemas"
import type { CoreApiRoutines, GateRoutineInForce } from "@eido/schemas"
import { nextBill } from "./events"
import { countRuns, endedByMail, history } from "./store"

type State = CoreApiRoutines["routines"][number]

function stateOf(
  db: DatabaseSync,
  entry: GateRoutineInForce,
  timezone: string,
  now: Date
): State {
  const { routine } = entry
  const { id, when, on } = routine
  const runs = countRuns(db, id, new Date(entry.since))
  const { date } = localParts(now, timezone)
  const ended = endedByMail(db, entry)
    ? "mail"
    : endedBy(routine, { date, runs })
  let next: Date | undefined
  if (on && ended === undefined)
    if (when.type === "time") {
      const run = nextRun(when, timezone, now)
      if (
        run !== undefined &&
        endedBy(routine, { date: run.date, runs }) === undefined
      )
        next = run.at
    } else if (when.type === "bill") next = nextBill(db, when, timezone, now)
  return {
    id,
    ...(next === undefined ? {} : { next: next.toISOString() }),
    ...(ended === undefined ? {} : { ended }),
    runs,
    history: history(db, id),
  }
}

/** When each routine runs next, whether it has ended, and its last runs. */
export function routinesState(
  db: DatabaseSync,
  routines: readonly GateRoutineInForce[],
  timezone: string,
  now: Date
): CoreApiRoutines {
  return {
    timezone,
    routines: routines.map((entry) => stateOf(db, entry, timezone, now)),
  }
}
