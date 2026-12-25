import type { DatabaseSync } from "node:sqlite"
import {
  localParts,
  nextRun,
  parseSlot,
  routineProblem,
  routineSlot,
} from "@eido/schemas"
import type {
  CoreApiRoutineTry,
  GateRoutine,
  GateRoutineCheck,
  GateRoutineStep,
} from "@eido/schemas"
import { createMailReader, soonestBill, subjectOfBill } from "./events"
import { ownDate, subjectFacts } from "./run"
import { runAsk, runWrite, whyOf } from "./steps"
import type { ModelStepDeps, StepSubject } from "./steps"
import type { RoutineGate } from "./types"

// One try of a routine that the owner is still writing (ADR 0026): the reading is done for real, and
// the gate says what would become of each change. It writes nothing, here or in the gate: no run,
// no record of what was read, no proposal.

type TryStep = CoreApiRoutineTry["steps"][number]

export class RoutineInvalid extends Error {
  override readonly name = "RoutineInvalid"
}

interface TryDeps extends Omit<ModelStepDeps, "store"> {
  gate: Pick<RoutineGate, "check">
  timezone: string
  own: () => ReadonlySet<string>
}

/** How far back a try looks for a mail that would have started the routine. */
const LOOK_BACK_MS = 90 * 86_400_000
/** Stands for a mail when none of the last months would have started it. */
const NO_MAIL = "0".repeat(64)
const NO_BILL = Number.MAX_SAFE_INTEGER

/** A run to try: the next time, the last mail that would have started it, or the next bill. */
function sampleSlot(
  db: DatabaseSync,
  routine: GateRoutine,
  { own, timezone, now }: TryDeps
): string {
  const { when } = routine
  const at = now()
  const { date } = localParts(at, timezone)
  switch (when.type) {
    case "time":
      return nextRun(when, timezone, at)?.date ?? date
    case "bill":
      return (
        soonestBill(db, routine, timezone, at) ??
        routineSlot.bill(NO_BILL, date)
      )
    case "mail": {
      const reader = createMailReader(db, own)
      // By date: a first sync may have stored the newest mail first.
      const mail = reader
        .since(0, new Date(at.getTime() - LOOK_BACK_MS))
        .filter(
          (one) =>
            (when.people === undefined || reader.from(one, when.people)) &&
            (!when.answers || reader.answersOwner(one))
        )
        .sort((a, b) => a.at.getTime() - b.at.getTime())
        .at(-1)
      return routineSlot.mail(mail?.sha256 ?? NO_MAIL)
    }
  }
}

function documentOf(db: DatabaseSync, slot: string): string | undefined {
  const parsed = parseSlot(slot)
  if (parsed.type === "mail")
    return parsed.sha256 === NO_MAIL ? undefined : parsed.sha256
  return parsed.type === "bill"
    ? subjectOfBill(db, parsed.obligation)?.document
    : undefined
}

const checked = (
  step: GateRoutineStep,
  { outcome, confirm, why, intent }: GateRoutineCheck
): TryStep => ({
  do: step.do,
  outcome,
  ...(confirm === undefined ? {} : { confirm }),
  ...(why === undefined ? {} : { why }),
  ...(intent === undefined ? {} : { intent }),
})

async function tryStep(
  routine: GateRoutine,
  place: number,
  step: GateRoutineStep,
  slot: string,
  subject: StepSubject,
  deps: TryDeps,
  signal: AbortSignal
): Promise<TryStep> {
  const { gate } = deps
  const model = { ...deps, store: false }
  const check = (intent?: Record<string, unknown>) =>
    gate.check({
      routine,
      slot,
      step: place,
      ...ownDate(slot, deps.now(), deps.timezone),
      ...(intent === undefined ? {} : { intent }),
    })
  switch (step.do) {
    case "brief":
      return { do: step.do, outcome: "done" }
    case "ask": {
      const { outcome, why, answer } = await runAsk(
        step,
        subject,
        model,
        signal
      )
      return {
        do: step.do,
        outcome: outcome === "proposed" ? "done" : outcome,
        ...(why === undefined ? {} : { why }),
        ...(answer === undefined ? {} : { answer }),
      }
    }
    case "write": {
      let last: GateRoutineCheck | undefined
      const { outcome, why } = await runWrite(
        step,
        subject,
        async ({ intent }) => {
          // The gate says it back as it would be stored, or not at all when it refuses it.
          last = {
            ...(intent === undefined ? {} : { intent }),
            ...(await check(intent)),
          }
          return { id: "try", tier: "approval", state: "pending" }
        },
        model,
        signal
      )
      return last === undefined || outcome === "not_run"
        ? {
            do: step.do,
            outcome: outcome === "not_run" ? outcome : "nothing",
            ...(why === undefined ? {} : { why }),
          }
        : checked(step, last)
    }
    case "email":
    case "todo":
      return checked(step, await check())
  }
}

/** Does each step of a routine as far as it goes without changing anything. */
export async function tryRoutine(
  routine: GateRoutine,
  deps: TryDeps,
  signal: AbortSignal
): Promise<CoreApiRoutineTry> {
  const problem = routineProblem(routine)
  if (problem !== undefined) throw new RoutineInvalid(problem)
  const { db, now, timezone } = deps
  const slot = sampleSlot(db, routine, deps)
  const document = documentOf(db, slot)
  const subject: StepSubject = {
    facts: subjectFacts(slot, now(), timezone),
    ...(document === undefined ? {} : { document }),
  }
  const steps: TryStep[] = []
  for (const [place, step] of routine.steps.entries())
    try {
      steps.push(
        await tryStep(routine, place, step, slot, subject, deps, signal)
      )
    } catch (error) {
      signal.throwIfAborted()
      steps.push({
        do: step.do,
        outcome: "not_run",
        why: whyOf(error),
      })
    }
  return { steps }
}
