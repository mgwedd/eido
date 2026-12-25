import type { DatabaseSync } from "node:sqlite"
import { endedBy, localParts, nextRun } from "@eido/schemas"
import type { CoreApiRoutines, GateRoutineInForce } from "@eido/schemas"
import { nextBill } from "./events"
import { countRuns, datePassed, endedByMail, history } from "./store"

type State = CoreApiRoutines["routines"][number]

function stateOf(
  db: DatabaseSync,
  entry: GateRoutineInForce,
  timezone: string,
  now: Date
): State {
  const { routine } = entry
  const { id, when, on } = routine
  const runs = countRuns(db, id, new Date(entry.endsSince))
  const { date } = localParts(now, timezone)
  const ended = endedByMail(db, entry)
    ? "mail"
    : endedBy(routine, { date, runs })
  let next: Date | undefined
  if (on && ended === undefined)
    if (when.type === "time") {
      let run = nextRun(when, timezone, now)
      // A day has one run: none comes again when the time moved to later, or the owner went west.
      while (run !== undefined && datePassed(db, id, run.date, now))
        run = nextRun(when, timezone, run.at)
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
