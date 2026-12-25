import {
  ROUTINE_WHY_WORDS,
  validateCoreApiRoutines,
  validateGateRoutinesView,
  type CoreApiRoutines,
  type GateRoutinesView,
} from "@eido/schemas"
import { read, type Failure } from "@/lib/activity"
import { stillAsks } from "@/lib/exec-outcome"
import { thingHref } from "@/lib/things"

const GATE_URL = "/api/gate/routines"
const CORE_URL = "/api/core/routines"

/** A routine that asks for the owner: its name, why, and where it is settled. */
export type RoutineNeed = { name: string; detail: string; href: string }

export type RoutineNeeds = {
  /** On, and a step of its latest run did not run. */
  stopped: RoutineNeed[]
  /** An assistant suggested it. */
  suggested: RoutineNeed[]
}

/**
 * What the routines ask of the owner today. A step left out because the owner changed the routine
 * asks nothing, and neither does a run from longer ago than a change that did not go through may.
 */
export function routineNeeds(
  view: Pick<GateRoutinesView, "routines" | "suggested">,
  { routines }: Pick<CoreApiRoutines, "routines">,
  now: Date
): RoutineNeeds {
  const latest = new Map(routines.map(({ id, history }) => [id, history[0]]))
  return {
    stopped: view.routines.flatMap(({ routine: { id, name, on } }) => {
      const run = latest.get(id)
      if (!on || run === undefined || !stillAsks(run.at, now)) return []
      const step = run.steps.find(
        ({ outcome, why }) => outcome === "not_run" && why !== "stopped"
      )
      if (step === undefined) return []
      const why = step.why && `. ${ROUTINE_WHY_WORDS[step.why]}`
      return [
        {
          name,
          detail: `A step did not run${why ?? ""}`,
          href: thingHref("routines", { routine: id }),
        },
      ]
    }),
    suggested: view.suggested.map(({ id, routine: { name } }) => ({
      name,
      detail: "Claude suggests it. Nothing runs until you turn it on",
      href: thingHref("routines", { suggested: id }),
    })),
  }
}

/** The gate knows the names and the suggestions, core what became of the runs. */
export async function loadRoutineNeeds(
  signal: AbortSignal
): Promise<({ status: "ready" } & RoutineNeeds) | Failure> {
  const [view, runs] = await Promise.all([
    read(GATE_URL, signal, validateGateRoutinesView),
    read(CORE_URL, signal, validateCoreApiRoutines),
  ])
  if (view.status !== "ready") return view
  if (runs.status !== "ready") return runs
  return {
    status: "ready",
    ...routineNeeds(view.value, runs.value, new Date()),
  }
}

/** One chip for all of them: it opens the one there is, or the routines when there are more. */
const chipOf = (
  needs: readonly RoutineNeed[],
  one: string,
  many: string
): { text: string; href: string } | undefined => {
  const [first] = needs
  if (first === undefined) return undefined
  return needs.length === 1
    ? { text: `${one}: ${first.name}`, href: first.href }
    : { text: many, href: thingHref("routines") }
}

export const stoppedChip = (stopped: readonly RoutineNeed[]) =>
  chipOf(
    stopped,
    "A step did not run",
    `Steps did not run in ${String(stopped.length)} routines`
  )

export const suggestedChip = (suggested: readonly RoutineNeed[]) =>
  chipOf(
    suggested,
    "Claude suggests a routine",
    `Claude suggests ${String(suggested.length)} routines`
  )
