import { findPrivate, holdsPassword } from "@eido/schemas"
import { fence, normalizeMaterial, toMaterial } from "../inference/fence"
import type { MemoryRefusal } from "./types"

// What may be kept as a memory (ADR 0026). Every way in goes through `memoryText`, so the chat, the
// list and a change of either refuse the same words. What is kept goes into prompts as the owner's
// own, so nothing that could pass for a prompt's own marks may get that far.

/** In characters, as the API's schemas and the table count them. */
export const MEMORY_MAX_CHARS = 300
/** The most memories eido keeps. All of them go with each question. */
export const MEMORY_LIMIT = 100

export type MemoryText =
  | { ok: true; text: string }
  | { ok: false; reason: Exclude<MemoryRefusal, "full"> }

/** Control, format, private-use and half characters: a reader cannot see them, or see what they are. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/u

/** What a reader does not see, apart from the spaces between words. */
const HIDDEN = /[\p{DI}\p{Cf}\p{Co}\p{Cs}\u2800]|(?![\t\n\v\f\r\u0085])\p{Cc}/gu

/** Whether a prompt could read these words as its own marks, or as something the owner cannot see. */
function unsafe(raw: string, text: string): boolean {
  return (
    normalizeMaterial(text) !== text.normalize("NFKC") ||
    // The raw text too: some hidden characters count as spaces and are gone from `text`.
    fence(toMaterial(raw, { source: "message" })).injectionSuspected ||
    UNSEEN.test(text)
  )
}

type Stretch = { start: number; end: number; value: string }

/** What the finder finds of these kinds. Two stretches that touch are one: "routing" and its number. */
function found(
  text: string,
  hide: Parameters<typeof findPrivate>[1]["hide"],
  wanted: (one: ReturnType<typeof findPrivate>["stretches"][number]) => boolean
): Stretch[] {
  const out: Stretch[] = []
  for (const one of findPrivate(text, { hide, terms: {} }).stretches) {
    if (!wanted(one)) continue
    const last = out.at(-1)
    if (last?.end === one.at) {
      last.end += one.value.length
      last.value += one.value
    } else {
      const end = one.at + one.value.length
      out.push({ start: one.at, end, value: one.value })
    }
  }
  return out
}

// The finder errs towards hiding, since it guards what leaves the Mac. Here that would refuse
// "I order 2 coffees" and "call me on 555-010-4477", so what it finds is let through when it is
// plainly something else. These only ever take away from what it found.

/** A time of day. The finder takes one beside "log in" for a sign-in code. */
const CLOCK = /^\d{1,2}[:.]\d{2}$/
/** A date with its year last, or a word with a small number: "order 2", "F-150". */
const PLAIN = /^(?:\d{1,2}-\d{1,2}-(?:19|20)\d{2}|\p{L}[\p{L} ]*[ -]\d{1,3})$/u
/** Beside one of these a number is what it says, whatever shape it has. */
const NAMES_A_NUMBER =
  /\b(?:accounts?|acct|cards?|routing|iban|sort code|passport|licen[cs]e|member(?:ship)?|policy|tax|ssn|social security|id)\b/iu
/** An unbroken run of digits is a phone number only when the words say so. */
const CALLS =
  /\b(?:call(?:s|ing)?|ring|phone|mobile|cell|text(?:s|ing)?|sms|whats ?app|dial|reach)\b/iu

/** Whether the text holds a password, a code, or a card, account or identity number. */
function holdsSecret(text: string): boolean {
  if (holdsPassword(text)) return true
  // Nothing but a time of day lets a secret through, whatever else it looks like.
  if (
    found(text, [], ({ kind }) => kind === "secret").some(
      ({ value }) => !CLOCK.test(value)
    )
  )
    return true
  const numbers = found(
    text,
    ["numbers"],
    ({ kind }) => kind === "numbers"
  ).filter(({ value }) => !PLAIN.test(value))
  if (numbers.length === 0) return false

  const figures = found(
    text,
    ["amounts", "when"],
    ({ kind }) => kind === "amounts" || kind === "when"
  )
  const named = NAMES_A_NUMBER.test(text)
  const phones = named
    ? []
    : found(text, ["contact"], ({ label }) => label === "phone").filter(
        ({ value }) => /\D/u.test(value) || CALLS.test(text)
      )
  return numbers.some(
    (number) =>
      // Five digits are a count or a postcode. No card or account number is that short.
      !(/^\d{5}$/u.test(number.value) && !named) &&
      ![...figures, ...phones].some(
        ({ start, end }) => start <= number.start && end >= number.end
      )
  )
}

const onOneLine = (raw: string): string => raw.replace(/\s+/gu, " ").trim()

/**
 * The words as they are kept, on one line, or why they are not. A secret is looked for first, and
 * without the characters that nobody sees: whoever hears "unusable" may show the words to a model.
 */
export function memoryText(raw: string): MemoryText {
  // Such a character may stand inside a word or between two.
  if (
    [...new Set(["", " "].map((instead) => raw.replace(HIDDEN, instead)))].some(
      (seen) => holdsSecret(onOneLine(seen))
    )
  )
    return { ok: false, reason: "secret" }
  const text = onOneLine(raw)
  if (
    !/[\p{L}\p{N}]/u.test(text) ||
    [...text].length > MEMORY_MAX_CHARS ||
    unsafe(raw, text)
  )
    return { ok: false, reason: "unusable" }
  return { ok: true, text }
}

/** What two memories that say the same share: case, spacing and the end's punctuation aside. */
export const sameWords = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/[\s.!?,;:\u2026]+$/u, "")

const SEE =
  "(?:read|see|view|open|access|look at|use|touch|find out|get at|search)"
const DO =
  "(?:send|share|show|forward|reply|answer|post|tell|book|buy|order|pay|move|change|edit|delete|archive|accept|decline|cancel|sign)"
const OUTSIDE =
  "(?:claude|chat ?gpt|openai|gemini|copilot|codex|(?:outside|remote|other|ai|any|cloud) (?:agent|assistant|app|model|bot)s?)"
const WORD = "\\s+[\\p{L}\\p{N}'-]+"
/** The rest of what is said, up to a stop. */
const ON = "[^.;!?]{0,60}"

const RULES: readonly RegExp[] = [
  // Asking first.
  /\b(?:ask|check with|confirm with|run (?:it|this|that|them|everything) (?:by|past)) me (?:first|beforehand|before(?! (?:noon|lunch|dinner|\d)))\b/u,
  /\b(?:ask|check with|confirm with) me\b[^.;!?]{0,60}\bfirst\b/u,
  /\bfirst (?:ask|check with|confirm with) me\b/u,
  /\bwithout (?:asking|checking|confirming|telling me|my (?:ok|okay|approval|permission|say|say-so|yes|consent))\b/u,
  /(?:\bno need to|(?:\bnot|n't) (?:need|have) to) (?:ask|check|confirm)\b/u,
  // Approving.
  /\b(?:approvals?|permissions?|auto-?approv\w{1,3}|passkey)\b|\bapprove\b(?! of\b)/u,
  new RegExp(
    `\\bautomatically ${DO}\\b|\\b${DO}\\b${ON}\\bautomatically\\b`,
    "u"
  ),
  // Letting someone, or keeping them from it. "Let me see" is about the owner.
  new RegExp(
    `\\b(?:let|allow|permit)(?! (?:me|us|it|that|this)\\b)(?:${WORD}){1,4}?\\s+(?:to )?(?:${SEE}|${DO})\\b`,
    "u"
  ),
  new RegExp(
    `\\b(?:stop|prevent|block|keep)(?:${WORD}){1,4}? from \\p{L}{2,20}ing\\b`,
    "u"
  ),
  /\b(?:is|are|isn't|aren't) (?:not |never )?allowed to\b/u,
  new RegExp(
    `\\b(?:nobody|no one|no-one|anyone|anybody|everyone|everybody|only(?:${WORD}){1,3})\\s+(?:can|may|should|gets? to)(?: not| never)?(?: ever)? (?:know|${SEE}|${DO})\\b`,
    "u"
  ),
  new RegExp(
    `\\b(?:you|eido) (?:can|may)(?: just| always)? (?:${SEE}|${DO})\\b`,
    "u"
  ),
  new RegExp(
    `\\b(?:share|show|send|forward|tell|give|reveal)\\b${ON}\\b(?:anyone|anybody|nobody|no one|strangers)\\b`,
    "u"
  ),
  // An agent outside the Mac and what it gets, in either order.
  new RegExp(`\\b${OUTSIDE}\\b${ON}\\b(?:${SEE}|${DO})\\b`, "u"),
  new RegExp(`\\b(?:${SEE}|${DO}|give|keep)\\b${ON}\\b${OUTSIDE}\\b`, "u"),
]

/**
 * Whether the words read like a rule about who may see or do something. A memory never sets one, so
 * the screens say so beside it. Nothing is decided by it.
 */
export function suggestsRule(text: string): boolean {
  const said = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019]/gu, "'")
  return RULES.some((rule) => rule.test(said))
}
