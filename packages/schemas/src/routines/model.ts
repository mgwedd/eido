import type {
  GateRoutine,
  GateRoutinePeople,
  GateRoutineStep,
} from "../generated/types"
import { isPersonalDomain } from "../access/domains"
import { groupsOf, matchEntry } from "../access/groups"
import type { AccessFacts } from "../access/groups"
import { isCalendarDate } from "../local-time"
import { blanksProblem } from "./blanks"

// What a routine is (ADR 0025), and the rules its schema cannot say. The gate checks them before it
// prepares a signature and again on every read, and the card checks them while the owner writes.

/** The routine every eido starts with. It is one like any other once the owner signs a list. */
export const BRIEF_ROUTINE: GateRoutine = {
  id: "morning-brief",
  name: "Morning brief",
  on: true,
  when: {
    type: "time",
    time: "07:00",
    repeat: { every: "week", days: [1, 2, 3, 4, 5, 6, 7], step: 1 },
    missed: "once",
  },
  steps: [{ do: "brief" }],
  alert: false,
}

/** What is in force until the owner signs routines of their own, and while those cannot be read. */
export const FIRST_ROUTINES: readonly GateRoutine[] = [BRIEF_ROUTINE]

const makesBrief = (routine: GateRoutine): boolean =>
  routine.steps.some((step) => step.do === "brief")

function peopleProblem(people: GateRoutinePeople): string | undefined {
  for (const text of people.match) {
    const entry = matchEntry(text)
    if (entry === undefined || "phone" in entry)
      return `${text} is no mail address or domain`
    if ("domain" in entry && isPersonalDomain(entry.domain))
      return `anyone can have an address at ${entry.domain}, so name the whole address`
  }
  return undefined
}

function whenProblem({ when }: GateRoutine): string | undefined {
  switch (when.type) {
    case "time": {
      const { repeat, from } = when
      if (from !== undefined && !isCalendarDate(from))
        return `${from} is no date`
      if (repeat.step > 1 && from === undefined)
        return "it needs a first date to count from"
      if (
        repeat.every === "week" &&
        new Set(repeat.days).size !== repeat.days.length
      )
        return "a day is there twice"
      return undefined
    }
    case "mail":
      if (when.people !== undefined) return peopleProblem(when.people)
      return when.answers
        ? undefined
        : "say whose mail it listens for, or that it answers yours"
    case "bill":
      return undefined
  }
}

function endsProblem({ ends }: GateRoutine): string | undefined {
  if (ends?.type === "mail") return peopleProblem(ends.people)
  return ends?.type === "date" && !isCalendarDate(ends.date)
    ? `${ends.date} is no date`
    : undefined
}

/** The parts of a step that may hold blanks. */
function wordsOf(step: GateRoutineStep): readonly string[] {
  switch (step.do) {
    case "email":
      return [step.subject, step.body]
    case "todo":
      return [step.title, step.notes ?? ""]
    case "ask":
      return [step.question]
    case "write":
      return [step.request]
    case "brief":
      return []
  }
}

/** An email goes to whole addresses: a name says too little about who would get it. */
function recipientProblem(step: GateRoutineStep): string | undefined {
  if (step.do !== "email") return undefined
  const other = [...step.to, ...(step.cc ?? [])].find((text) => {
    const entry = matchEntry(text)
    return entry === undefined || !("address" in entry)
  })
  return other === undefined ? undefined : `${other} is no mail address`
}

/** What is wrong with a routine that its schema cannot say, or undefined. */
export function routineProblem(routine: GateRoutine): string | undefined {
  const { when, steps } = routine
  const briefs = steps.filter((step) => step.do === "brief").length
  if (briefs > 1) return "it makes the brief twice"
  if (briefs > 0 && when.type !== "time") return "the brief needs a time"
  return (
    whenProblem(routine) ??
    endsProblem(routine) ??
    steps.map(recipientProblem).find((problem) => problem !== undefined) ??
    steps
      .flatMap(wordsOf)
      .map((text) => blanksProblem(text, when.type === "bill"))
      .find((problem) => problem !== undefined)
  )
}

/** What is wrong with a whole list, or undefined. */
export function routinesProblem(
  routines: readonly GateRoutine[]
): string | undefined {
  if (new Set(routines.map(({ id }) => id)).size !== routines.length)
    return "two routines have one id"
  // The brief is stored once a day, so a second one would never show anything.
  if (routines.filter(makesBrief).length > 1)
    return "two routines make the brief"
  for (const routine of routines) {
    const problem = routineProblem(routine)
    if (problem !== undefined) return `${routine.name}: ${problem}`
  }
  return undefined
}

/**
 * Whether a change to the list only stops things: every routine left is as it was, or paused. That
 * takes no signature. Anything else, turning a paused one on again too, does.
 */
export function onlyStops(
  before: readonly GateRoutine[],
  after: readonly GateRoutine[]
): boolean {
  const known = new Map(before.map((routine) => [routine.id, routine]))
  return after.every((routine) => {
    const old = known.get(routine.id)
    return (
      old !== undefined &&
      (same(old, routine) || (old.on && same({ ...old, on: false }, routine)))
    )
  })
}

/** Whether two parsed JSON values say the same, whatever the order of their keys. */
function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, at) => same(item, b[at]))
  if (isRecord(a) && isRecord(b)) {
    const names = Object.keys(a)
    return (
      names.length === Object.keys(b).length &&
      names.every((name) => Object.hasOwn(b, name) && same(a[name], b[name]))
    )
  }
  return a === b
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Whether a mail is from someone a routine listens for, by the matcher the access rules use. The
 * caller passes only the addresses eido can vouch for, since anyone can write a From line.
 */
export function fromPeople(
  people: GateRoutinePeople,
  facts: AccessFacts
): boolean {
  const group = {
    id: "people",
    kind: "person" as const,
    name: people.name,
    match: people.match,
    about: "",
    areas: [],
  }
  return (
    groupsOf([{ edition: 1, dial: 0, groups: [group], lines: [] }], facts)
      .length > 0
  )
}
