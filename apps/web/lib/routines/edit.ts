import type {
  CoreApiRoutineDraft,
  GateRoutine,
  GateRoutinePeople,
  GateRoutineStep,
  GateRoutineWhen,
  RoutineBlank,
} from "@eido/schemas"
import type { MailAccount } from "@/lib/routines/api"

// A routine while the owner writes it. Every edit keeps what it does not name, so nothing the gate
// holds is lost on the way through the card.

export type When<T extends GateRoutineWhen["type"]> = Extract<
  GateRoutineWhen,
  { type: T }
>
export type Step<T extends GateRoutineStep["do"]> = Extract<
  GateRoutineStep,
  { do: T }
>
export type Ends = NonNullable<GateRoutine["ends"]>

/** One thing in a routine that opens to be changed. */
export type Place = { blank: RoutineBlank | "name"; step?: number }

export const samePlace = (a: Place | null, b: Place): boolean =>
  a !== null && a.blank === b.blank && a.step === b.step

export const MAX_STEPS = 5
export const MAX_ROUTINES = 40

/** An account that is still to be chosen. One is never guessed among several. */
export const NO_ACCOUNT = ""

const NOBODY: GateRoutinePeople = { name: "", match: [] }

/** What a kind of start holds before the owner changes it. */
export function emptyWhen(type: GateRoutineWhen["type"]): GateRoutineWhen {
  switch (type) {
    case "time":
      return {
        type,
        time: "09:00",
        repeat: { every: "week", days: [1, 2, 3, 4, 5], step: 1 },
        missed: "once",
      }
    case "mail":
      return { type, answers: false, people: NOBODY }
    case "bill":
      return { type, daysBefore: 3, time: "09:00" }
  }
}

export function emptyStep(kind: GateRoutineStep["do"]): GateRoutineStep {
  switch (kind) {
    case "brief":
      return { do: kind }
    case "ask":
      return { do: kind, question: "" }
    case "write":
      return { do: kind, request: "" }
    case "email":
      return { do: kind, account: NO_ACCOUNT, to: [], subject: "", body: "" }
    case "todo":
      return { do: kind, title: "" }
  }
}

export function emptyEnds(type: Ends["type"], today: string): Ends {
  switch (type) {
    case "date":
      return { type, date: today }
    case "runs":
      return { type, runs: 12 }
    case "mail":
      return { type, people: NOBODY }
  }
}

/** One routine with every blank still to fill in. */
export const emptyRoutine = (): GateRoutine => ({
  id: uniquePart(),
  name: "",
  on: true,
  when: emptyWhen("time"),
  steps: [emptyStep("todo")],
  alert: true,
})

/** With `ends` left out when it never does: the gate takes no empty one. */
export function withEnds(
  routine: GateRoutine,
  ends: Ends | undefined
): GateRoutine {
  if (ends !== undefined) return { ...routine, ends }
  const next = { ...routine }
  delete next.ends
  return next
}

export const withStep = (
  routine: GateRoutine,
  at: number,
  step: GateRoutineStep
): GateRoutine => ({
  ...routine,
  steps: routine.steps.map((one, place) => (place === at ? step : one)),
})

/** Swaps a step with the one after it. */
export function swapSteps(routine: GateRoutine, at: number): GateRoutine {
  const steps = [...routine.steps]
  const moved = steps.splice(at, 1)
  steps.splice(at + 1, 0, ...moved)
  return { ...routine, steps }
}

/** The list with this routine in its place, or at the end when it is new. */
export const withRoutine = (
  routines: readonly GateRoutine[],
  routine: GateRoutine
): GateRoutine[] =>
  routines.some(({ id }) => id === routine.id)
    ? routines.map((one) => (one.id === routine.id ? routine : one))
    : [...routines, routine]

/** Whether two values say the same, whatever the order their fields were written down in. */
function same(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return a === b
  const fields = new Map(Object.entries(a))
  const others = Object.entries(b)
  return (
    fields.size === others.length &&
    others.every(
      ([name, value]) => fields.has(name) && same(fields.get(name), value)
    )
  )
}

export const sameRoutine: (a: GateRoutine, b: GateRoutine) => boolean = same

export const sameRoutines: (
  a: readonly GateRoutine[],
  b: readonly GateRoutine[]
) => boolean = same

/** Eight characters that make an id nobody else has. */
export const uniquePart = (): string => crypto.randomUUID().slice(0, 8)

/** "note-to-the-landlord-1f2e3d4c": the gate's pattern, and never over its 40 characters. */
export function routineId(name: string, unique: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")
    .slice(0, 30)
    .replace(/-$/, "")
  return slug === "" ? unique : `${slug}-${unique}`
}

/** With the only account there is wherever none is chosen yet. */
export function withAccount(
  routine: GateRoutine,
  accounts: readonly MailAccount[] | undefined
): GateRoutine {
  const [only, ...others] = accounts ?? []
  if (only === undefined || others.length > 0) return routine
  return {
    ...routine,
    steps: routine.steps.map((step) =>
      step.do === "email" && step.account === NO_ACCOUNT
        ? { ...step, account: only.connector }
        : step
    ),
  }
}

/** What a sentence left open that the routine itself does not show. */
export type OpenBlank = "when" | "ends"

/**
 * A drafted routine as the card starts with it, and what it still has to ask. Its id is only the
 * part nobody else has: the name goes before it once the owner turns it on (`routineId`).
 */
export function startOf({ routine, needs = [] }: CoreApiRoutineDraft): {
  routine: GateRoutine
  open: readonly OpenBlank[]
} {
  if (routine === undefined) return { routine: emptyRoutine(), open: [] }
  const asksAccount = new Set(
    needs.flatMap(({ what, step }) => (what === "account" ? [step] : []))
  )
  return {
    routine: {
      ...routine,
      id: uniquePart(),
      steps: routine.steps.map((step, at) =>
        step.do === "email" && asksAccount.has(at)
          ? { ...step, account: NO_ACCOUNT }
          : step
      ),
    },
    open: needs.flatMap(({ what }) =>
      what === "when" || what === "ends" ? [what] : []
    ),
  }
}
