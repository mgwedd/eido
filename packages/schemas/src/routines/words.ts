import type {
  GateRoutine,
  GateRoutineStep,
  GateRoutineWhen,
  RoutineWhy,
} from "../generated/types"
import { parseTime } from "../local-time"
import { dateInWords } from "./blanks"

// The one set of words for routines (ADR 0026), so the card, an approval and Activity say the same.

const DAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const

const list = (items: readonly string[]): string =>
  items.length < 2
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1) ?? ""}`

/** `09:05` as "9:05 AM". */
export function timeInWords(time: string): string {
  const minutes = parseTime(time)
  const hour = Math.floor(minutes / 60)
  return `${String(hour % 12 || 12)}:${time.slice(3)} ${hour < 12 ? "AM" : "PM"}`
}

export function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13
  const end = teen ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")
  return `${String(n)}${end}`
}

function repeatInWords(
  repeat: Extract<GateRoutineWhen, { type: "time" }>["repeat"]
): string {
  const { step } = repeat
  if (repeat.every === "month") {
    const day =
      repeat.day === 31 ? "the last day" : `the ${ordinal(repeat.day)}`
    const each =
      step === 1
        ? "every month"
        : step === 12
          ? "one month a year"
          : `every ${step === 2 ? "other" : ordinal(step)} month`
    return `on ${day} of ${each}`
  }
  const days = [...repeat.days].sort((a, b) => a - b)
  const key = days.join("")
  const named =
    key === "1234567"
      ? undefined
      : key === "12345"
        ? "weekdays"
        : list(days.map((day) => `${DAYS[day - 1] ?? ""}s`))
  if (step === 1) return named === undefined ? "every day" : `on ${named}`
  const week = `every ${step === 2 ? "other" : ordinal(step)} week`
  return named === undefined ? `every day of ${week}` : `on ${named}, ${week}`
}

/** When a routine runs, to follow a capital or a comma: "on the 1st of every month at 9:00 AM". */
export function whenInWords(when: GateRoutineWhen): string {
  switch (when.type) {
    case "time":
      return `${repeatInWords(when.repeat)} at ${timeInWords(when.time)}`
    case "mail":
      return when.people === undefined
        ? "when someone answers a mail of mine"
        : when.answers
          ? `when ${when.people.name} answers a mail of mine`
          : `when mail from ${when.people.name} arrives`
    case "bill":
      return when.daysBefore === 0
        ? `on the day a bill is due, at ${timeInWords(when.time)}`
        : `${String(when.daysBefore)} ${when.daysBefore === 1 ? "day" : "days"} before a bill is due, at ${timeInWords(when.time)}`
  }
}

const quoted = (text: string): string => {
  const line = text.trim().replace(/\s+/g, " ")
  return `“${line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line}”`
}

export function stepInWords(step: GateRoutineStep): string {
  switch (step.do) {
    case "brief":
      return "make my morning brief"
    case "ask":
      return `look up ${quoted(step.question)}`
    case "write":
      return `write what I asked for: ${quoted(step.request)}`
    case "email": {
      const [first = "", ...more] = step.to
      const others = more.length + (step.cc?.length ?? 0)
      return `prepare an email to ${first}${others === 0 ? "" : ` and ${String(others)} more`}`
    }
    case "todo":
      return `add the to-do ${quoted(step.title)}`
  }
}

export function endsInWords(ends: GateRoutine["ends"]): string {
  switch (ends?.type) {
    case undefined:
      return "until I stop it"
    case "date":
      return `until ${dateInWords(ends.date)}`
    case "runs":
      return ends.runs === 1 ? "once" : `${String(ends.runs)} times`
    case "mail":
      return `until mail from ${ends.people.name} arrives`
  }
}

/** What the owner can change in a routine's sentence. */
export type RoutineBlank = "when" | "do" | "alert" | "ends"

export type RoutinePart =
  { text: string } | { blank: RoutineBlank; text: string; step?: number }

const capital = (text: string): string =>
  text.charAt(0).toUpperCase() + text.slice(1)

/** A routine as one sentence with blanks. */
export function routineSentence(routine: GateRoutine): RoutinePart[] {
  return [
    { blank: "when", text: capital(whenInWords(routine.when)) },
    { text: ", " },
    ...routine.steps.flatMap((step, at): RoutinePart[] => [
      ...(at === 0
        ? []
        : [{ text: at === routine.steps.length - 1 ? " and " : ", " }]),
      { blank: "do", text: stepInWords(step), step: at },
    ]),
    { text: ", then " },
    { blank: "alert", text: routine.alert ? "alert me" : "show it quietly" },
    { text: ", " },
    { blank: "ends", text: endsInWords(routine.ends) },
    { text: "." },
  ]
}

/** Why a step did not run. */
export const ROUTINE_WHY_WORDS: Readonly<Record<RoutineWhy, string>> = {
  rules: "Your rules no longer allow it",
  connection: "The connection it needs is off or not answering",
  account: "There is no account it can send from",
  model: "The model on your Mac did not answer",
  stopped: "You changed or stopped the routine meanwhile",
  limit: "It had run too often that day",
  failed: "Something went wrong",
}

/**
 * Why the gate let go of a change that a routine had waiting, by the reason on its history row: a
 * new run made a newer one, or the routine was changed or deleted.
 */
export const ROUTINE_REASONS = {
  lapsed:
    "Nobody answered before its routine asked again, so eido let this one go",
  routine_changed: "You changed or deleted its routine, so eido let it go",
} as const

export type RoutineReason = keyof typeof ROUTINE_REASONS

export function isRoutineReason(reason: unknown): reason is RoutineReason {
  return typeof reason === "string" && Object.hasOwn(ROUTINE_REASONS, reason)
}
