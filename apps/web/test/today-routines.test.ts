import { expect, test } from "vitest"
import type { CoreApiRoutineRun, GateRoutine } from "@eido/schemas"
import { routineNeeds } from "../lib/today-routines"
import {
  coreRoutines,
  gateRoutines,
  routine,
  run,
} from "./fixtures/from-routines"

const NOW = new Date("2026-12-19T12:00:00.000Z")

/** What the one routine asks after these runs, newest first. */
const stopped = (
  history: CoreApiRoutineRun[],
  over: Partial<GateRoutine> = {}
) =>
  routineNeeds(
    gateRoutines({
      routines: [{ routine: routine(over), since: "2026-11-01T00:00:00.000Z" }],
    }),
    coreRoutines(history),
    NOW
  ).stopped.map(({ detail }) => detail)

const did = run({
  steps: [
    { do: "ask", outcome: "nothing" },
    { do: "todo", outcome: "done" },
  ],
})

test("a routine asks only when a step of its latest run did not run", () => {
  expect(stopped([run()])).toEqual([
    "A step did not run. Your rules no longer allow it",
  ])
  expect(
    stopped([run({ steps: [{ do: "brief", outcome: "not_run" }] })])
  ).toEqual(["A step did not run"])
  expect(stopped([did, run({ at: "2026-12-18T09:00:00.000Z" })])).toEqual([])
  expect(stopped([])).toEqual([])
})

test("a paused one, one the owner changed meanwhile and one from over a week ago ask nothing", () => {
  expect(stopped([run()], { on: false })).toEqual([])
  expect(
    stopped([
      run({ steps: [{ do: "todo", outcome: "not_run", why: "stopped" }] }),
    ])
  ).toEqual([])
  expect(stopped([run({ at: "2026-12-13T12:00:00.000Z" })])).toHaveLength(1)
  expect(stopped([run({ at: "2026-12-12T12:00:00.000Z" })])).toEqual([])
})
