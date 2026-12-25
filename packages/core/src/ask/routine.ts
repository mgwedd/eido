import type { CoreApiRoutineDraft } from "@eido/schemas"
import { CHAT_COVERAGE_LABEL } from "./chat"
import type { AskResult } from "./types"

// A sentence in the chat that asks for something again and again (ADR 0026) is answered with the
// card of the routine it comes to. Code finds such a sentence and writes the answer, so no model
// ever says that something was saved: a routine begins when the owner turns it on in the card.

const DAY =
  "(?:mon|tues|wednes|thurs|fri|satur|sun)days?|days?|mornings?|evenings?|nights?|afternoons?|weekdays?|weekends?|weeks?|months?|quarters?|years?"
/** Something that repeats: "every other Friday", "on the 1st of each month", "weekly". */
const REPEATS = new RegExp(
  `\\b(?:every|each)\\s+(?:(?:other|single|\\d+|\\d+(?:st|nd|rd|th)|\\p{L}+)\\s+){0,2}(?:${DAY})\\b|\\b(?:every|each)\\s+(?:the\\s+)?\\d+(?:st|nd|rd|th)\\b|\\b(?:daily|weekly|monthly|quarterly|yearly|biweekly|fortnightly)\\b|\\bon\\s+(?:mondays|tuesdays|wednesdays|thursdays|fridays|saturdays|sundays|weekdays|weekends)\\b`,
  "iu"
)
/** Something that is waited for: "when Rowan answers", "3 days before a bill is due". */
const WAITS =
  /\b(?:when|whenever|if|once|as soon as|each time|every time)\b[^.?!]*\b(?:writes?|answers?|repl(?:y|ies)|e-?mails?|mails?|messages?|comes? in|arrives?|is due|comes? due|are due)\b|\bbefore\s+(?:an?|any|each|every|bills)\b[^.?!]*\bdue\b/iu
/** What eido is asked to do then. */
const DOES =
  /\b(?:e-?mail|send|write|draft|prepare|remind|add|make|create|tell|show|give|let me know|look up|check|find|search|summari[sz]e|sum up|ask|forward|alert|notify|do)\b/iu
/** A question about what is, and not a wish for something to happen. */
const QUESTION =
  /^\s*(?:(?:and|so|but|ok|okay)[\s,]+)?(?:what|which|who|whom|whose|where|why|how|when\s+(?:did|do|does|is|are|was|were|will|has|have|had)|is|are|was|were|did|does|do\s+(?:i|we|you|they)|has|have|had|am)\b/iu

/**
 * Whether a sentence may ask for a routine. It only decides whether the model on the Mac is asked to
 * fill in the form: a sentence that turns out to say none is handled as any other.
 */
export function asksForRoutine(sentence: string): boolean {
  return (
    !QUESTION.test(sentence) &&
    (REPEATS.test(sentence) || WAITS.test(sentence)) &&
    DOES.test(sentence)
  )
}

export const ROUTINE_ANSWER =
  "This is how I understand it. It starts when you turn it on in the card."
export const ROUTINE_OPEN_ANSWER =
  "This is how I understand it, with something left for you to fill in. It starts when you turn it on in the card."

/** The turn that shows a drafted routine. */
export function routineResult(draft: CoreApiRoutineDraft): AskResult {
  return {
    status: "answered",
    answer: draft.needs === undefined ? ROUTINE_ANSWER : ROUTINE_OPEN_ANSWER,
    citations: [],
    coverage: {
      searched: 0,
      matched: 0,
      readInFull: 0,
      readPartially: 0,
      notRead: 0,
      label: CHAT_COVERAGE_LABEL,
    },
    facts: { matchCount: null },
    figures: [],
    followUps: [],
    droppedTags: [],
    possiblyTruncated: false,
    route: "propose",
    routine: draft,
  }
}
