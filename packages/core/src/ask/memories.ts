import type { Captured } from "../memory/types"
import { chatResult } from "./chat"
import type { AskResult } from "./types"

// What Ask says about memories (ADR 0026). Code writes every sentence here, so a turn never claims
// to have kept something that was not kept. A place is named with its address, which the chat
// shows as a link.

export const FORGET_ANSWER =
  "You can delete it in Memories (/?open=memories). I never delete one from a message."

const REFUSED = {
  secret: "I don’t keep passwords, codes or account numbers.",
  full: "My memories are full. You can delete some in Memories (/?open=memories).",
  unusable:
    "I haven’t saved that as a memory. You can add it in Memories (/?open=memories).",
  untyped:
    "I only remember what you type yourself. You can add it in Memories (/?open=memories).",
} as const satisfies Record<NonNullable<Captured["refused"]>, string>

/** For `unusable` beside what was kept. */
const REST_REFUSED =
  "I haven’t saved the rest. You can add it in Memories (/?open=memories)."

const RULE_HINT =
  "A memory can’t change who sees or does what, but a rule can: Who gets what (/?open=access)."

const LEAD = "^(?:(?:please|eido|hey|ok|okay|can you|could you)[\\s,]+)*"
const FORGETS = new RegExp(
  `${LEAD}(?:forget (?:that |what |about how )?(?:i|i['’]m|my|we|everything|all)\\b|forget that[.!]?$|stop remembering\\b|(?:forget|delete|remove|erase|clear) (?:that |this |my |the |all |your |all my |all the |all your )?memor(?:y|ies)\\b)`,
  "iu"
)

/** The owner wants a memory gone. Code answers where to do that. */
export const asksToForget = (question: string): boolean =>
  FORGETS.test(question.trim())

const LIKING = "(?:like|prefer|love|hate|dislike|avoid|enjoy)"
const ABOUT_MEMORIES = [
  `\\bwhat (?:do|don['’]t) i (?:usually |normally |generally |really )?${LIKING}\\b`,
  `\\b(?:which|what) \\w+ do i (?:usually |normally )?${LIKING}\\b`,
  `\\bhow do i (?:usually |normally )?(?:like|prefer|take my)\\b`,
  `^(?:and |so |eido,? )?do i (?:usually |normally )?${LIKING}\\b`,
  `\\b(?:what|anything) (?:else )?(?:do|did) (?:you|i) (?:know|remember|tell you|have) (?:about|on) (?:me\\b|how i\\b|what i\\b|my (?:likes|preferences|habits|tastes?))`,
  `\\bwhat (?:have i told|did i tell) you (?:about (?:me|myself|how i|what i|my (?:likes|preferences|habits|tastes?))|to remember)\\b`,
  `\\bwhat do you remember(?: about me)?\\s*\\??$`,
  `\\bwhat are my (?:memories|preferences|likes|dislikes)\\b`,
].map((pattern) => new RegExp(pattern, "iu"))

/** Whether the owner asks about what they told eido, which no search of their mail can answer. */
export const asksAboutMemories = (question: string): boolean =>
  ABOUT_MEMORIES.some((pattern) => pattern.test(question.trim()))

/** What the owner hears of what was kept from their message, and of what was not. */
function captureNote({ remembered, refused }: Captured): string {
  const said: string[] = []
  if (remembered.length > 0)
    said.push(
      remembered.every(({ before }) => before !== undefined)
        ? "I’ve changed what I remember."
        : "I’ll remember that."
    )
  if (refused !== undefined)
    said.push(
      refused === "unusable" && remembered.length > 0
        ? REST_REFUSED
        : REFUSED[refused]
    )
  if (said.length === 0) said.push("I already remember that.")
  if (remembered.some(({ suggestsRule }) => suggestsRule)) said.push(RULE_HINT)
  return said.join(" ")
}

const saved = ({ remembered }: Captured): Pick<AskResult, "remembered"> =>
  remembered.length === 0 ? {} : { remembered }

/** An answer that code wrote, with nothing searched. */
export const codeAnswer = (answer: string): AskResult =>
  chatResult({
    status: "answered",
    answer,
    droppedTags: [],
    possiblyTruncated: false,
  })

/** The whole turn, for a message that only said something to keep. */
export const captureAnswer = (
  captured: Captured,
  more?: string
): AskResult => ({
  ...codeAnswer([captureNote(captured), more].filter(Boolean).join(" ")),
  ...saved(captured),
})

/** `result`, with what was kept from the same message said at its end. */
export function withCapture(result: AskResult, captured: Captured): AskResult {
  const note = captureNote(captured)
  // Of a refused turn the chat shows the reason, not the answer.
  const said =
    result.status === "refused"
      ? { reason: `${result.reason ?? "no answer"}. ${note}` }
      : { answer: `${result.answer}\n\n${note}` }
  return { ...result, ...said, memoryNote: note, ...saved(captured) }
}
