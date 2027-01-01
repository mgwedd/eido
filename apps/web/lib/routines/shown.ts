import {
  blanksProblem,
  fillBlanks,
  matchEntry,
  type BlankFacts,
  type GateRoutine,
  type GateRoutinePeople,
  type GateRoutineStep,
} from "@eido/schemas"

// A routine and its texts as the card shows them while parts of them are still empty.

export const capital = (text: string): string =>
  text.charAt(0).toUpperCase() + text.slice(1)

/** What each kind of step is called where its own words are not there. */
export const STEP_NAMES: Readonly<Record<GateRoutineStep["do"], string>> = {
  email: "Email",
  todo: "To-do",
  ask: "Look something up",
  write: "Write something",
  brief: "Morning brief",
}

/** Under a routine that an assistant suggested, wherever it is listed. */
export const SUGGESTED_WORDS =
  "Claude suggests it. Nothing runs until you turn it on"

const someone = (people: GateRoutinePeople): GateRoutinePeople =>
  people.name.trim() === "" ? { ...people, name: "someone" } : people

const said = (text: string): string => (text.trim() === "" ? "…" : text)

function shownStep(step: GateRoutineStep): GateRoutineStep {
  switch (step.do) {
    case "brief":
      return step
    case "ask":
      return { ...step, question: said(step.question) }
    case "write":
      return { ...step, request: said(step.request) }
    case "email":
      return step.to.length === 0 ? { ...step, to: ["someone"] } : step
    case "todo":
      return { ...step, title: said(step.title) }
  }
}

/** With a word in every empty place, so its sentence reads as one. Never what is saved. */
export function shownRoutine(routine: GateRoutine): GateRoutine {
  const { when, ends } = routine
  return {
    ...routine,
    when:
      when.type === "mail" && when.people !== undefined
        ? { ...when, people: someone(when.people) }
        : when,
    steps: routine.steps.map(shownStep),
    ...(ends?.type === "mail"
      ? { ends: { ...ends, people: someone(ends.people) } }
      : {}),
  }
}

/** "12 more times": how the sentence says a number of runs that counts from now on. */
export const moreTimes = (runs: number): string =>
  runs === 1 ? "once more" : `${String(runs)} more times`

/** A name in the sentence, and what counts as theirs: whole addresses, and domains for everyone there. */
type Listened = { name: string; counts: readonly string[] }

/**
 * Whom each name in the sentence stands for, as the gate matches it. What it can match nobody by is
 * left out, since a routine with such an entry is never saved.
 */
export function listened({ when, ends }: GateRoutine): Listened[] {
  const named = [
    when.type === "mail" ? when.people : undefined,
    ends?.type === "mail" ? ends.people : undefined,
  ].flatMap((people): Listened[] => {
    if (people === undefined) return []
    const counts = people.match.flatMap((text) => {
      const entry = matchEntry(text)
      if (entry === undefined || "phone" in entry) return []
      return "address" in entry ? entry.address : `anyone at ${entry.domain}`
    })
    const name = people.name.trim() === "" ? "Someone" : people.name
    // Nothing to add when there is nobody, or the name is the address itself.
    return counts.every((one) => one === name) ? [] : [{ name, counts }]
  })
  // The same people can start a routine and end it.
  return named.filter(
    (one, at) =>
      at ===
      named.findIndex(
        ({ name, counts }) =>
          name === one.name && counts.join() === one.counts.join()
      )
  )
}

/** A piece of a text. `date`: it stands for a date, filled in or, when `wrong`, not to be. */
export type TextPiece = { text: string; date?: true; wrong?: true }

/** A text of the owner with its dates filled in, piece by piece, so that each can be marked. */
export const textPieces = (text: string, facts: BlankFacts): TextPiece[] =>
  text
    .split(/(\{[^{}]*\})/)
    .filter((piece) => piece !== "")
    .map((piece): TextPiece => {
      if (!piece.startsWith("{") || !piece.endsWith("}")) return { text: piece }
      return blanksProblem(piece, facts.due !== undefined) === undefined
        ? { text: fillBlanks(piece, facts), date: true }
        : { text: piece, date: true, wrong: true }
    })
