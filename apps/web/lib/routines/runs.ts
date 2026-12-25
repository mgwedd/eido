import {
  endedBy,
  isLapseReason,
  localParts,
  nextRun,
  parseSlot,
  type CoreApiRoutineRun,
  type CoreApiRoutines,
  type GateRoutine,
  type GateRoutineInForce,
  type GateRoutineProposal,
} from "@eido/schemas"
import type { Mark } from "@/components/things/marks"

// The past and the coming runs of a routine. Core knows what each run did, and the gate what became
// of each change it proposed, so a past run is both of them together.

type RunStep = CoreApiRoutineRun["steps"][number]
export type CoreRoutine = CoreApiRoutines["routines"][number]

/** What one step of a past run came to. */
export type StepOutcome = RunStep & {
  label: string
  mark: Mark
  /** The change it proposed, where the gate still knows it. */
  proposal?: GateRoutineProposal
}

export type PastRun = {
  slot: string
  at: string
  state: CoreApiRoutineRun["state"]
  late: boolean
  /** Why it was left out, when it was. */
  leftOut?: CoreApiRoutineRun["leftOut"]
  label: string
  mark: Mark
  steps: readonly StepOutcome[]
}

/** What became of a change, in the words under a run. */
function became({ state, kind, reason }: GateRoutineProposal): {
  label: string
  mark: Mark
} {
  if (isLapseReason(reason)) return { label: "Lapsed", mark: "past" }
  switch (state) {
    case "proposed":
    case "pending":
      return { label: "Waits", mark: "waits" }
    case "approved":
      return { label: "On its way", mark: "so" }
    case "executed":
      return { label: kind === "email.send" ? "Sent" : "Done", mark: "so" }
    case "failed":
      return { label: "Did not go through", mark: "stopped" }
    case "rejected":
      return { label: "Turned down", mark: "past" }
  }
}

function outcomeOf(
  step: RunStep,
  proposal: GateRoutineProposal | undefined
): StepOutcome {
  if (step.outcome === "not_run")
    return { ...step, label: "Did not run", mark: "stopped" }
  if (proposal !== undefined) return { ...step, ...became(proposal), proposal }
  return step.outcome === "nothing"
    ? { ...step, label: "Nothing found", mark: "past" }
    : { ...step, label: "Done", mark: "so" }
}

/** What counts most for the whole run: what went wrong, then what waits, then what was done. */
const WEIGHT: readonly Mark[] = ["stopped", "waits", "so", "past"]

function runOf(
  { slot, at, state, late, leftOut, steps }: CoreApiRoutineRun,
  proposals: readonly GateRoutineProposal[]
): PastRun {
  const outcomes = steps.map((step, place) =>
    outcomeOf(
      step,
      proposals.find((one) => one.slot === slot && one.step === place)
    )
  )
  const shown = WEIGHT.map((mark) =>
    outcomes.find((one) => one.mark === mark)
  ).find((one) => one !== undefined) ?? { label: "Done", mark: "so" as const }
  const run = { slot, at, state, late: late === true, steps: outcomes }
  if (state === "skipped")
    return { ...run, leftOut, label: "Left out", mark: "past" }
  if (state === "running") return { ...run, label: "Running", mark: "so" }
  return { ...run, label: shown.label, mark: shown.mark }
}

/** The past runs of a routine, oldest first. */
export const pastRuns = (
  id: string,
  core: CoreRoutine | undefined,
  proposals: readonly GateRoutineProposal[]
): PastRun[] =>
  (core?.history ?? [])
    .map((run) =>
      runOf(
        run,
        proposals.filter((one) => one.routineId === id)
      )
    )
    .reverse()

/**
 * The coming runs there is a date for, from core's next one on where it says one. Before a change is
 * saved core knows of none for it, so its times are worked out here.
 */
export function comingRuns(
  routine: GateRoutine,
  {
    timezone,
    now,
    runs = 0,
    next,
    had = [],
    count,
  }: {
    timezone: string
    now: Date
    /** How many of its runs its end counts already. */
    runs?: number
    /** When core runs it next, for as long as it starts as core knows it. */
    next?: string | undefined
    /** The runs it had: a date has one at most, whatever time the routine is moved to. */
    had?: readonly Pick<PastRun, "slot">[]
    count: number
  }
): Date[] {
  const { when } = routine
  if (when.type === "mail") return []
  if (when.type === "bill") return next === undefined ? [] : [new Date(next)]
  const coming: Date[] = []
  // `nextRun` answers with the one after a moment, and core's own is the first.
  let from =
    next === undefined
      ? now
      : new Date(Math.max(now.getTime(), Date.parse(next) - 1))
  while (coming.length < count) {
    const run = nextRun(when, timezone, from)
    const before = runs + coming.length
    if (
      run === undefined ||
      endedBy(routine, { date: run.date, runs: before }) !== undefined
    )
      break
    if (!had.some(({ slot }) => slot === run.date)) coming.push(run.at)
    from = run.at
  }
  return coming
}

/** The date a run belongs to in the owner's time zone: its own, or for an event when it ran. */
export function runDate(
  { slot, at }: Pick<PastRun, "slot" | "at">,
  timezone: string
): string {
  const run = parseSlot(slot)
  return run.type === "time"
    ? run.date
    : localParts(new Date(at), timezone).date
}

/** How a routine stands, for its row in the list. */
export type Standing = {
  mark: Mark
  state:
    | { is: "waits"; count: number }
    | { is: "paused" | "ended" | "stopped" | "on" }
}

export function standingOf(
  { routine, since }: GateRoutineInForce,
  core: CoreRoutine | undefined,
  proposals: readonly GateRoutineProposal[]
): Standing {
  const count = proposals.filter(
    ({ routineId, state }) => routineId === routine.id && state === "pending"
  ).length
  if (count > 0) return { mark: "waits", state: { is: "waits", count } }
  if (!routine.on) return { mark: "past", state: { is: "paused" } }
  if (core?.ended !== undefined) return { mark: "past", state: { is: "ended" } }
  const last = pastRuns(routine.id, core, proposals).at(-1)
  // A run from before it was changed or turned on again says nothing about it now.
  return last?.mark === "stopped" && last.at >= since
    ? { mark: "stopped", state: { is: "stopped" } }
    : { mark: "so", state: { is: "on" } }
}
