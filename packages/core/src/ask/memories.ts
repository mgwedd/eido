import { meaningfulWords, stemOf } from "../memory/words"
import type { Captured, KnownMemories } from "../memory/types"
import { detectAreas } from "../context/tools"
import { claimsForgotten, claimsKept } from "./answer"
import { CHAT_MEMORY_UNCHANGED, chatResult } from "./chat"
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

/** Beside what was kept, when an answer says more was. */
const ONLY_TYPED = "I only remember what you type yourself."

/** For `unusable` beside what was kept. */
const REST_REFUSED =
  "I haven’t saved the rest. You can add it in Memories (/?open=memories)."

const RULE_HINT =
  "A memory can’t change who sees or does what, but a rule can: Who gets what (/?open=access)."

// Code answers these alone only when the message holds nothing else: whatever is left over would be
// lost. When in doubt the turn goes on, and `claimsForgotten` keeps its reply honest.

const LEAD =
  /^(?:(?:please|eido|hey|ok|okay|so|and|actually|no|oh|never mind|i want you to|i['’]d like you to|can you|could you|you can|will you|would you|tell me|remind me)[\s,]+)*/iu

/** A longer message holds something else. */
const MOST_CHARS = 300

/** The sentences of a short message, without what ends them: a stop, "please", thanks. */
const sentencesIn = (message: string): string[] =>
  (message.length > MOST_CHARS ? "" : message)
    .split(/(?<=[.!?…])\s+|\n+/u)
    .map((sentence) =>
      sentence
        .replace(/[\s.!…]+$/u, "")
        .replace(/[\s,]+(?:please|thanks|thank you|eido|now)(?=\??$)/iu, "")
    )
    .filter(
      (sentence) =>
        sentence !== "" && !/^(?:please|thanks|thank you)$/iu.test(sentence)
    )

/**
 * Whether what follows a comma or an "and" goes on with the same thing: a single word ("tea and
 * coffee"), or another clause of the same kind ("and that I hate jam").
 */
const goesOn = (parts: readonly string[]): boolean =>
  parts.every((part) =>
    /^(?:\S+|(?:that|what|how) (?:i|i['’]m|my|we)\b.*)$/iu.test(part)
  )

const PART =
  /\s*(?:[,;:–—]|\s-\s)\s*(?:(?:and|or) )?|\s+(?:and|or|but|then)\s+/iu

const FORGETS =
  /^(?:forget (?:(?:that |what |about how |how )?(?:i|i['’]m|my|we|everything|all)\b|that$)|stop remembering\b|(?:forget|delete|remove|erase|clear|wipe|reset) (?:(?:that|this|it|everything) from your memory$|(?:my|the|that|this|all|your) (?:\S+ ){0,3}preferences?$)|(?:forget|delete|remove|erase|clear|wipe|reset) (?:(?:that|this|my|the|all|your) ){0,3}memor(?:y|ies)(?:$| (?:about|that|of|saying|where)\b))/iu
/** "Forget tea" and "delete what you know about my allergy" count when one memory says each of these words. */
const FORGETS_THING =
  /^(?:(?:forget|delete|remove|erase|get rid of|drop(?=.*\bmemor(?:y|ies)\b)) (?:about )?(?!that\b|about\b)|(?:do not|don['’]?t) remember )\S.{0,60}$/iu
const POLITE = /\b(?:can|could|will|would) you\b/iu
/** "Forget I asked" takes back a question, and what follows it may be the new one. */
const TAKES_BACK = /\b(?:asked|question|request|message)\b/iu

const stemsIn = (text: string): Set<string> =>
  new Set([...meaningfulWords(text)].map(stemOf))

/** What a wish to forget is said with, whatever it is about. */
const ABOUT_ANY = stemsIn(
  "memory forget delete remove erase clear wipe reset drop rid know knows note information more anymore stop remembering tell told like dislike preference habit taste"
)

const aboutIn = (text: string): string[] =>
  [...stemsIn(text)].filter((word) => !ABOUT_ANY.has(word))

/** Whether a message is about memories in general, or about something one of them says. */
function meansMemory(message: string, known: ReadonlySet<string>): boolean {
  const about = aboutIn(message)
  return (
    about.length === 0 ||
    /\b(?:memor(?:y|ies)|remembering)\b/iu.test(message) ||
    about.some((word) => known.has(word))
  )
}

/** "Delete the meeting on Friday" is about the calendar, whatever a memory says of Fridays. */
const isElsewhere = (text: string): boolean =>
  !/^forget\b|\bmemor(?:y|ies)\b/iu.test(text) &&
  (detectAreas(text).length > 0 ||
    /\b(?:calls?|lunch|dinner|breakfast|appointments?|bookings?)\b/iu.test(
      text
    ))

const forgetsKnown = (
  text: string,
  known: readonly ReadonlySet<string>[]
): boolean => {
  const about = aboutIn(text)
  return (
    FORGETS_THING.test(text) &&
    about.length > 0 &&
    !isElsewhere(text) &&
    known.some((memory) => about.every((word) => memory.has(word)))
  )
}

/** The owner wants a memory gone, and nothing else. Code answers where to do that. */
export function asksToForget(
  question: string,
  { memories }: KnownMemories
): boolean {
  const sentences = sentencesIn(question)
  const known = memories.map(({ text }) => stemsIn(text))
  return (
    sentences.length > 0 &&
    meansMemory(question, new Set(known.flatMap((words) => [...words]))) &&
    sentences.every((sentence) => {
      const [first = "", ...more] = sentence
        .replace(LEAD, "")
        .replace(/\?$/u, "")
        .split(PART)
      return (
        (!sentence.endsWith("?") || POLITE.test(sentence)) &&
        (FORGETS.test(first) || forgetsKnown(first, known)) &&
        !TAKES_BACK.test(first) &&
        goesOn(more)
      )
    })
  )
}

const USUALLY = "(?:usually |normally |generally |really )?"
const LIKING = "(?:like|prefer|love|hate|dislike|avoid|enjoy)"
const TASTES = "my (?:likes|dislikes|preferences|habits|tastes?)"
const ABOUT_ME = `(?:about|on) (?:me|myself|how i\\b.*|what i\\b.*|${TASTES})`
const ABOUT_MEMORIES = [
  `what (?:do|don['’]t) i ${USUALLY}${LIKING}\\b.*`,
  `(?:which|what) \\w+ do i ${USUALLY}${LIKING}\\b.*`,
  `how do i ${USUALLY}(?:(?:like|prefer)\\b.*|take my \\w+)`,
  `do i ${USUALLY}${LIKING}\\b.*`,
  `(?:what|anything) (?:else )?(?:do|did) (?:you|i) (?:know|remember|tell you|have) ${ABOUT_ME}`,
  `what (?:have i told|did i tell) you (?:${ABOUT_ME}|to remember)`,
  "what do you remember",
  `what are (?:my memories|${TASTES})`,
].map((pattern) => new RegExp(`^${pattern}\\?*$`, "iu"))

/** What asks about one thing at hand, which no memory knows: "about the lease Cleo sent". */
const AT_HAND =
  /\b(?:do i .*\b(?:like|prefer|love|hate|dislike|avoid|enjoy)\b.* (?:about|if|unless|because|this|that|these|those)|(?:avoid|enjoy) the|sent|said|wrote|asked|gave)\b/iu

/** Whether the owner asks only about what they told eido, which no search of their mail can answer. */
export function asksAboutMemories(question: string): boolean {
  const [first = "", ...others] = sentencesIn(question)
  const asked = first.replace(LEAD, "")
  return (
    others.length === 0 &&
    ABOUT_MEMORIES.some((pattern) => pattern.test(asked)) &&
    !AT_HAND.test(asked) &&
    goesOn(asked.split(PART).slice(1))
  )
}

/** Whether what the message says is remembered now, by this turn or an earlier one. */
export const remembersIt = ({ remembered, refused }: Captured): boolean =>
  remembered.length > 0 || refused === undefined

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
  const memoryNote = [result.memoryNote, note].filter(Boolean).join("\n\n")
  return { ...result, ...said, memoryNote, ...saved(captured) }
}

/**
 * `result`, and when it says it kept or deleted something, that it did not: what an answer was
 * found in may tell the model to say so. `kept`: this turn did keep something, which the owner
 * hears after it (`withCapture`), and which no text it read can add to. A chat reply is
 * held to it by `runChat`.
 */
export function withoutClaims(result: AskResult, kept: boolean): AskResult {
  const { answer, route, status } = result
  if (status !== "answered" || route === "chat") return result
  const saysKept = claimsKept(answer, false)
  // That nothing changed answers both claims.
  const note =
    saysKept && !kept
      ? CHAT_MEMORY_UNCHANGED
      : [
          saysKept ? ONLY_TYPED : "",
          claimsForgotten(answer, false) ? FORGET_ANSWER : "",
        ]
          .filter(Boolean)
          .join(" ")
  return note === ""
    ? result
    : { ...result, answer: `${answer}\n\n${note}`, memoryNote: note }
}
