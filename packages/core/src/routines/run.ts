import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import { localParts, parseSlot, runsOn } from "@eido/schemas"
import type {
  GateProposeResult,
  GateRoutine,
  GateRoutineStep,
} from "@eido/schemas"
import { DEFAULT_BRIEF_CONFIG, generateBrief } from "../brief/index"
import { subjectOfBill, subjectOfMail } from "./events"
import type { RunSubject } from "./events"
import type { RoutinesInForce } from "./list"
import { StepWaits, isDown, runAsk, runChange, runWrite } from "./steps"
import type { ModelStepDeps, StepSubject } from "./steps"
import { beginStep, endRun, endStep, noteWait } from "./store"
import type { Run, StepResult } from "./store"
import type { RoutineGate } from "./types"

// One run of a routine, from its first step that has no outcome (ADR 0026). Every step is written
// down when it begins and when it ends, and the gate knows a change by the routine, the slot and the
// step, so a run that was cut off goes on and nothing of it happens twice.

/**
 * How often a step is tried, a minute apart, when the model does not answer or something goes wrong:
 * a Mac that just woke is still loading its model. A gate that is down is waited for as long as it
 * takes, since it is also the one that tells the owner.
 */
const STEP_TRIES = 10

export interface RunDeps extends Omit<ModelStepDeps, "store"> {
  gate: RoutineGate
  inForce: () => Promise<RoutinesInForce>
  timezone: string
  /** Whether the model is free for this run. Without it the run goes as far as the first step that needs it. */
  usesModel: boolean
  /** Aborted when core stops. What was not finished goes on after the start. */
  signal: AbortSignal
  onError: (error: unknown) => void
}

export const needsModel = ({ do: what }: GateRoutineStep): boolean =>
  what === "ask" || what === "write"

/** Whether a routine still says when to run and what to do as it did. */
const sameWork = (a: GateRoutine, b: GateRoutine): boolean =>
  isDeepStrictEqual([a.when, a.steps], [b.when, b.steps])

/**
 * Whether the brief of a date is not worth making any more: the routine makes one later today, and
 * there is one brief a day, so an early one would keep that one from being made.
 */
export const laterToday = (
  { when }: GateRoutine,
  date: string,
  today: string
): boolean => when.type === "time" && date < today && runsOn(when, today)

function subjectOf(db: DatabaseSync, slot: string): RunSubject | undefined {
  const parsed = parseSlot(slot)
  if (parsed.type === "mail") return subjectOfMail(db, parsed.sha256)
  return parsed.type === "bill"
    ? subjectOfBill(db, parsed.obligation)
    : undefined
}

/** What the blanks of a run stand for: its own date, and for a bill the date it is due. */
export function subjectFacts(
  slot: string,
  at: Date,
  timezone: string
): StepSubject["facts"] {
  const parsed = parseSlot(slot)
  if (parsed.type === "time") return { date: parsed.date }
  const { date } = localParts(at, timezone)
  return parsed.type === "bill" ? { date, due: parsed.due } : { date }
}

/** The owner's date, which the gate cannot know, for a run that has none of its own. */
export const ownDate = (
  slot: string,
  now: Date,
  timezone: string
): { date?: string } =>
  parseSlot(slot).type === "time"
    ? {}
    : { date: localParts(now, timezone).date }

/** Does one step, or throws `StepWaits` when it may go through later. */
async function perform(
  run: Run,
  place: number,
  step: GateRoutineStep,
  deps: RunDeps
): Promise<StepResult> {
  const { db, gate, signal, timezone } = deps
  const { routine, slot, at } = run
  const about = subjectOf(db, slot)
  const subject: StepSubject = {
    facts: subjectFacts(slot, at, timezone),
    ...(about === undefined ? {} : { document: about.document }),
  }
  const request = {
    slot,
    step: place,
    ...ownDate(slot, deps.now(), timezone),
    ...(about === undefined ? {} : { subject: about.subject }),
  }
  const propose = (change: object = {}): Promise<GateProposeResult> =>
    gate.propose(routine.id, { ...request, ...change })
  switch (step.do) {
    case "brief": {
      const now = deps.now()
      if (laterToday(routine, slot, localParts(now, timezone).date))
        return { outcome: "nothing" }
      await generateBrief(db, now, { ...DEFAULT_BRIEF_CONFIG, timezone })
      return { outcome: "done" }
    }
    case "ask":
      return runAsk(step, subject, { ...deps, store: true }, signal)
    case "write":
      return runWrite(step, subject, propose, { ...deps, store: true }, signal)
    case "email":
    case "todo":
      return runChange(propose)
  }
}

/** Tries a step once more. Undefined when it has no outcome yet. */
async function attempt(
  run: Run,
  place: number,
  step: GateRoutineStep,
  live: boolean,
  deps: RunDeps
): Promise<StepResult | undefined> {
  const { db, signal, onError } = deps
  const { id } = run.routine
  const tries = await beginStep(db, id, run.slot, place)
  try {
    // The model is not asked to write what cannot be handed over.
    if (!live && step.do === "write") throw new StepWaits("connection", true)
    return await perform(run, place, step, deps)
  } catch (error) {
    if (signal.aborted) return undefined
    const waits = error instanceof StepWaits ? error : undefined
    if (waits === undefined) onError(error)
    const why = waits?.why ?? "failed"
    const counts = waits?.gate !== true
    if (counts && tries >= STEP_TRIES) return { outcome: "not_run", why }
    await noteWait(db, id, run.slot, place, { why, counts })
    return undefined
  }
}

/** Tells the owner that a run has something to show, or that a step of it did not run. */
async function tell(
  { routine, slot }: Run,
  results: readonly StepResult[],
  { gate, onError }: RunDeps
): Promise<"told" | "waits"> {
  const about = [
    ...(results.some(({ outcome }) => outcome === "not_run")
      ? (["not_run"] as const)
      : []),
    ...(routine.alert &&
    results.some(({ outcome }) => outcome === "done" || outcome === "proposed")
      ? (["result"] as const)
      : []),
  ]
  for (const what of about)
    try {
      // The gate sends one of each for a run, however often it is asked.
      await gate.alert(routine.id, { slot, about: what })
    } catch (error) {
      if (isDown(error)) return "waits"
      onError(error)
    }
  return "told"
}

/** Goes on with a run until it is finished or has to wait, for the model or the next minute. */
export async function carryOn(run: Run, deps: RunDeps): Promise<void> {
  const { db, signal } = deps
  const { routine, slot } = run
  const results = new Map(run.results)
  let told = routine
  for (const [place, step] of routine.steps.entries()) {
    if (results.has(place)) continue
    if (signal.aborted || (!deps.usesModel && needsModel(step))) return
    // Asked before every step: the owner may have stopped the routine during the last one.
    const { routines, live } = await deps.inForce()
    const now = routines.find((one) => one.routine.id === routine.id)?.routine
    const result: StepResult | undefined =
      now?.on === true && sameWork(now, routine)
        ? await attempt(run, place, step, live, deps)
        : { outcome: "not_run", why: "stopped" }
    if (result === undefined) return
    if (now !== undefined) told = now
    await endStep(db, routine.id, slot, place, result)
    results.set(place, result)
  }
  const waits = await tell(
    { ...run, routine: told },
    [...results.values()],
    deps
  )
  if (waits === "told") await endRun(db, routine.id, slot, deps.now())
}
