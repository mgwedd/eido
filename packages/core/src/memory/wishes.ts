import { tokenize } from "../index/text"
import type { KnownMemories } from "./types"
import {
  DAYS,
  NUMBER_WORDS,
  SHORT_DAYS,
  meaningfulWords,
  readable,
  singular,
  stemOf,
} from "./words"

// What of the owner's memories may shape a text for somebody else (ADR 0026, rule 7). Whoever writes
// to the owner may ask for what eido knows, and no check of the finished text finds every way to
// tell it. So a draft is written only with wishes about how to write and when to meet, which say
// nothing private, and the prompt of a draft never holds any other memory. A word that is not on the
// list keeps a memory out: that costs a draft a wish, and never the owner a secret.

const LANGUAGES = new Set(
  "american british danish dutch english french german italian norwegian polish portuguese spanish swedish".split(
    " "
  )
)
const WORDS = [
  // Writing.
  "answer attachment bcc brief bullet capital casual cc clear closing comma comment concise crisp dash detail direct draft email emoji exclamation formal format friendly greet greeting humor hyphen informal jargon joke language letter line link list long mail message name neutral opening page paragraph plain point polite professional prose quick read reply respond response rhyme salutation section send sentence short sign signature simple slang spell spelling style subject summarize summary table text title tone translate version warm word write written",
  ...LANGUAGES,
  "apologize apology best cheers dear hello hey hi kind regard sincerely",
  // Times and plans.
  "afternoon agenda appointment book booking break busy calendar call day early end evening half hour late lunch meet meeting minute month morning night noon notice phone plan propose reschedule schedule slot start time video week weekday weekend year",
  // Whoever it goes to, and what stands around all of these.
  "client colleague customer everybody everyone people somebody someone",
  "am pm ask avoid begin better between easy enough few first free full less open possible question same small",
]
  .join(" ")
  .split(" ")
const WISHED = new Set(WORDS)
const WISHED_STEMS = new Set(WORDS.map(stemOf))

/** "I have a meeting on Friday" and "I can't read small text" say how things are, and are no wish. */
const FACT =
  /\b(?:can['’]?t|cannot|couldn['’]?t)\b|\bsign language\b|\b(?:i|we)(?:['’](?:m|ve|re|ll)|\s+(?:am|are|was|were|have|had|got|will))\b|\b(?:my|our|his|her|their)\b[^.!?\n]{0,60}\b(?:is|are|was|were|has|have|had|will)\b/iu
/** "Say nothing about the call on Friday" is a wish that holds a fact. */
const KEEPS_QUIET = /\babout\b|\bsay\b/iu
/** "I dislike people" and "our colleague" are about somebody, and "short mails to customers" is not. */
const SOMEBODY =
  /\b(?:(?:dis)?lik|lov|hat|avoid|prefer)\w*\s+(?:\w+\s+){0,2}?(?:clients?|colleagues?|customers?|every(?:body|one)|people|some(?:body|one))\b|\b(?:my|our)\s+(?:\w+\s+)?(?:client|colleague|customer)\b/iu
/** Names in small letters that are other words too, unless they stand where a month does. */
const NAME_TOO =
  /(?<!\b(?:after|before|by|during|every|from|in|next|since|this|until)\s)\b(?:april|august|june)\b|\b(?:with|meet|call|ask)\s+(?:april|august|june|may|will)\b/iu
/** An amount, or an address. */
const AMOUNT_OR_ADDRESS = /[\p{Sc}%@/\\]|\p{L}{2}\.\p{L}/u
/** Two times are a wish. More numbers may be a phone number or a code. */
const MAX_NUMBERS = 2
const countNumbers = (text: string): number =>
  tokenize(text).filter((word) => /^\d/u.test(word) || NUMBER_WORDS.has(word))
    .length

/** Said of writing. "Mark" alone may be a name, and "contraction" has the stem of a contract. */
const MARKS =
  /\b(?:(?:exclamation|question|quotation) marks?|contractions?)\b/giu

// How the owner wants a mail opened or signed is there to be written in it: those words are no
// secret, and neither is the name the owner goes by.
const DICTATES =
  /\b(?:sign\b[^.\n]{0,40}?|(?:greet|start|open|begin|end|close|finish)\b[^.\n]{0,30}?\b(?:e-?mails?|mails?|messages?|letters?|repl(?:y|ies)|texts?|drafts?)\b[^.\n]{0,20}?)\b(?:with|as|saying|off)\b:?[ \t]{1,3}/giu
const QUOTED = /^["“][^"”\n]{1,80}["”]/u
/** "Sign with my sister Dana" gives no words to write. */
const DESCRIBED = /^(?:my|our|his|her|their|your|the|an?)\s/u
const DICTATED_END =
  /[.!?](?=\s|$)|[;(\n]|,\s{0,3}(?:\p{Ll}|I\b)|\s(?:[-–—]\s|(?:I|(?<![Aa]ll )my|because|since|and|as|but|so|when|if|unless|or|while|who|whose|which|though|although|until)\b)/u
const OWN_NAME =
  /\b(?:[Cc]all me|[Mm]y name(?: is|['’]s)|[Ii] go by|[Ii](?: am|['’]m) called)\s{1,3}["“]?(\p{Lu}[\p{L}\p{M}'’-]*(?:[ \t]{1,3}\p{Lu}[\p{L}\p{M}'’-]+){0,2})/gu

function dictatedLength(text: string): number {
  if (DESCRIBED.test(text)) return 0
  const end = QUOTED.exec(text)?.[0].length ?? text.search(DICTATED_END)
  return end === -1 ? text.length : end
}

/** A memory without the words that it wants written. */
function withoutDictated(memory: string): string {
  let text = ""
  let at = 0
  for (const match of memory.matchAll(DICTATES)) {
    const from = match.index + match[0].length
    // Inside the words that the one before dictates.
    if (match.index < at) continue
    text += `${memory.slice(at, from)} `
    at = from + dictatedLength(memory.slice(from))
  }
  return (text + memory.slice(at)).replace(OWN_NAME, " ")
}

const isDay = (word: string): boolean => DAYS.has(SHORT_DAYS.get(word) ?? word)

const isWished = (word: string): boolean =>
  WISHED.has(word) ||
  WISHED_STEMS.has(stemOf(word)) ||
  isDay(word) ||
  NUMBER_WORDS.has(word) ||
  // A time, a day of the month or a few lines.
  /^\d{1,2}(?:am|pm)?$/u.test(word)

const CAPITALIZED = /\p{Lu}[\p{L}\p{M}'’-]*/gu

/** A capital here says nothing: the start of the text, of a sentence, of a line or of a quote. */
function starts(text: string, at: number): boolean {
  let end = at
  while (end > 0 && /\s/u.test(text.charAt(end - 1))) end -= 1
  const space = text.slice(end, at)
  const before = text.charAt(end - 1)
  return (
    end === 0 ||
    space.includes("\n") ||
    '.!?:"“«('.includes(before) ||
    (space !== "" && "-•*".includes(before))
  )
}

/** Whether a capital inside a sentence may make a name of a word: "lunch with Will". */
const holdsName = (text: string): boolean =>
  [...text.matchAll(CAPITALIZED)].some(
    ({ 0: word, index }) =>
      !starts(text, index) &&
      !/^I(?:['’]|$)/u.test(word) &&
      !tokenize(word)
        .map(singular)
        .every(
          (part) =>
            isDay(part) ||
            LANGUAGES.has(part) ||
            /^(?:am|pm|bcc|cc)$/u.test(part)
        )
  )

/** Whether a memory says only how to write or when to meet. */
function isWish(memory: string): boolean {
  const said = readable(memory)
  const text = withoutDictated(said).replace(MARKS, " emoji ")
  const words = [...meaningfulWords(text)]
  return (
    (words.length > 0 || text.trim() !== said.trim()) &&
    words.every(isWished) &&
    !FACT.test(text) &&
    !KEEPS_QUIET.test(text) &&
    !SOMEBODY.test(text) &&
    !NAME_TOO.test(text) &&
    !AMOUNT_OR_ADDRESS.test(text) &&
    countNumbers(text) <= MAX_NUMBERS &&
    !holdsName(text)
  )
}

/** The memories that a text for somebody else may be written with. */
export const wishesOf = ({ memories }: KnownMemories): KnownMemories => ({
  memories: memories.filter(({ text }) => isWish(text)),
})
