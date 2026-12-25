import {
  blanksProblem,
  fillBlanks,
  type BlankFacts,
  type GateRoutine,
  type GateRoutinePeople,
  type GateRoutineStep,
} from "@eido/schemas"

// A routine and its texts as the card shows them while parts of them are still empty.

export const capital = (text: string): string =>
  text.charAt(0).toUpperCase() + text.slice(1)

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
