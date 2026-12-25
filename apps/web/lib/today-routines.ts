import {
  ROUTINE_WHY_WORDS,
  type CoreApiRoutines,
  type GateRoutinesView,
} from "@eido/schemas"
import { stillAsks } from "@/lib/exec-outcome"
import { loadRoutines, loadRuns } from "@/lib/routines/api"
import { SUGGESTED_WORDS } from "@/lib/routines/shown"
import { thingHref } from "@/lib/things"

/** A routine that asks for the owner: its name, why, and where it is settled. */
type RoutineNeed = { name: string; detail: string; href: string }

export type RoutineNeeds = {
  /** On, and a step of its latest run did not run. Null when core did not say how they ran. */
  stopped: RoutineNeed[] | null
  /** An assistant suggested it. */
  suggested: RoutineNeed[]
}

/**
 * What the routines ask of the owner today. A run from before the routine was turned on again or got
 * another start asks nothing. Nor does a step left out because the owner changed the routine, nor a
 * run from longer ago than a change that did not go through may.
 */
export function routineNeeds(
  view: Pick<GateRoutinesView, "routines" | "suggested">,
  runs: Pick<CoreApiRoutines, "routines"> | undefined,
  now: Date
): RoutineNeeds {
  const latest = new Map(
    runs?.routines.map(({ id, history }) => [id, history[0]])
  )
  const stopped = view.routines.flatMap(
    ({ routine: { id, name, on }, since }) => {
      const run = latest.get(id)
      if (!on || run === undefined || run.at < since) return []
      if (!stillAsks(run.at, now)) return []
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
    }
  )
  return {
    stopped: runs === undefined ? null : stopped,
    suggested: view.suggested.map(({ id, routine: { name } }) => ({
      name,
      detail: SUGGESTED_WORDS,
      href: thingHref("routines", { suggested: id }),
    })),
  }
}

/**
 * The gate knows the names and the suggestions, core what became of the runs. A suggestion comes
 * with no alert, so it shows here though core does not answer.
 */
export async function loadRoutineNeeds(
  signal: AbortSignal
): Promise<
  | ({ status: "ready" } & RoutineNeeds)
  | { status: "error" }
  | { status: "unauthenticated" }
> {
  try {
    const [list, runs] = await Promise.all([
      loadRoutines(signal),
      loadRuns(signal),
    ])
    if (list.status === "expired") return { status: "unauthenticated" }
    return list.status === "ready"
      ? { status: "ready", ...routineNeeds(list.view, runs, new Date()) }
      : { status: "error" }
  } catch {
    // Aborted on unmount; nothing to show.
    return { status: "error" }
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
