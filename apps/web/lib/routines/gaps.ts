import {
  routineProblem,
  routinesProblem,
  validateGateRoutine,
  type GateRoutine,
  type GateRoutinePeople,
  type GateRoutineStep,
  type GateRoutineWhen,
} from "@eido/schemas"
import {
  emptyWhen,
  NO_ACCOUNT,
  type OpenBlank,
  type Place,
} from "@/lib/routines/edit"
import { capital } from "@/lib/routines/shown"

// What still keeps a routine from being saved, and where in its sentence that is. The rules are the
// gate's own (`routineProblem`), asked about one part at a time, so each one shows beside its part.

export type Gap = {
  place: Place
  text: string
  /** Nothing is there yet, which is no mistake. */
  missing?: true
}

const blankText = (text: string): boolean => text.trim() === ""

const noPeople = ({ name, match }: GateRoutinePeople): boolean =>
  blankText(name) || match.length === 0

/** What a step has nothing for yet, in the order its fields stand. */
function missingIn(step: GateRoutineStep): string | undefined {
  switch (step.do) {
    case "brief":
      return undefined
    case "ask":
      return blankText(step.question) ? "Say what to look up" : undefined
    case "write":
      return blankText(step.request) ? "Say what to write" : undefined
    case "todo":
      return blankText(step.title) ? "Say what the to-do is" : undefined
    case "email":
      if (step.account === NO_ACCOUNT) return "Choose the account it goes from"
      if (step.to.length === 0) return "Say who the email goes to"
      if (blankText(step.subject)) return "Give the email a subject"
      return blankText(step.body) ? "Write the email" : undefined
  }
}

const PLAIN_STEP: GateRoutineStep = { do: "todo", title: "x" }
/** Starts of each kind with nothing wrong in them, to ask about a step or an end alone. */
const PLAIN_WHEN: Readonly<Record<GateRoutineWhen["type"], GateRoutineWhen>> = {
  time: emptyWhen("time"),
  bill: emptyWhen("bill"),
  mail: { type: "mail", answers: true },
}

/** Everything to fill in or put right, in the order of the sentence. */
export function gapsOf(
  routine: GateRoutine,
  others: readonly GateRoutine[],
  open: readonly OpenBlank[] = []
): Gap[] {
  const { name, when, steps, ends } = routine
  const gaps: Gap[] = []
  const missing = (place: Place, text: string) =>
    gaps.push({ place, text, missing: true })
  const wrong = (place: Place, problem: string | undefined) => {
    if (problem !== undefined) gaps.push({ place, text: capital(problem) })
  }
  /** What the gate finds wrong in one part, beside others with nothing wrong in them. */
  const problemIn = (part: Partial<GateRoutine>): string | undefined => {
    const alone: GateRoutine = {
      id: routine.id,
      name: "x",
      on: true,
      when: PLAIN_WHEN[when.type],
      steps: [PLAIN_STEP],
      alert: true,
      ...part,
    }
    return (
      routineProblem(alone) ??
      (validateGateRoutine(alone).ok ? undefined : "this is too long")
    )
  }

  if (blankText(name)) missing({ blank: "name" }, "Give it a name")

  if (when.type === "mail" && when.people && noPeople(when.people))
    missing({ blank: "when" }, "Say whose mail starts it")
  else if (open.includes("when"))
    missing({ blank: "when" }, "Check when it runs")
  else wrong({ blank: "when" }, problemIn({ when }))

  for (const [step, one] of steps.entries()) {
    const place: Place = { blank: "do", step }
    const text = missingIn(one)
    if (text !== undefined) missing(place, text)
    else wrong(place, problemIn({ steps: [one] }))
  }

  if (ends?.type === "mail" && noPeople(ends.people))
    missing({ blank: "ends" }, "Say whose mail ends it")
  else if (open.includes("ends"))
    missing({ blank: "ends" }, "Check when it ends")
  else if (ends !== undefined) wrong({ blank: "ends" }, problemIn({ ends }))

  // What no part has alone: the brief made twice, here or by another routine.
  if (gaps.length === 0)
    wrong(
      {
        blank: "do",
        step: steps.map((step) => step.do).lastIndexOf("brief"),
      },
      routineProblem(routine) ?? routinesProblem([...others, routine])
    )
  return gaps
}
