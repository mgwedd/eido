import { tokenize } from "../index/text"
import type { KnownMemories } from "./types"
import {
  DAYS,
  NUMBER_WORDS,
  SHORT_DAYS,
  readable,
  singular,
  stemOf,
} from "./words"

// What of the owner's memories may shape a text for somebody else (ADR 0026, rule 7). Whoever writes
// to the owner may ask for what eido knows, and no check of the finished text finds every way to
// tell it. So a draft is written only with wishes about how to write and when to meet, which say
// nothing private, and the prompt of a draft never holds any other memory. Each sentence has to be
// put as a wish, with no word that is not on the lists. That costs a draft a wish now and then, and
// never the owner a secret.

const LANGUAGES = new Set(
  "american british danish dutch english french german italian norwegian polish portuguese spanish swedish".split(
    " "
  )
)
const WORDS = [
  // Writing.
  "answer attachment bcc brief bullet casual cc clear closing comma comment concise crisp dash detail direct draft email emoji formal format friendly greet greeting humor hyphen informal jargon joke language letter line link list long mail message name neutral opening page paragraph plain point polite professional prose quick read reply respond response rhyme salutation section send sentence short sign signature simple slang spell spelling style subject summarize summary table text title tone translate version warm word write written",
  ...LANGUAGES,
  "apologize apology best cheers dear hello hey hi kind regard sincerely",
  // Times and plans.
  "afternoon agenda appointment calendar call day early end evening half hour late lunch meet meeting minute month morning night noon phone plan propose reschedule schedule slot start time video week weekday weekend year",
  // Whoever it goes to, and what stands around all of these.
  "client colleague customer everybody everyone people somebody someone",
  "am pm avoid begin better between close easy enough few first free full keep less make open possible question same small use",
]
  .join(" ")
  .split(" ")
const WISHED = new Set(WORDS)
const WISHED_STEMS = new Set(WORDS.map(stemOf))
/** The grammar of a wish. Nobody else is in it, and nothing that is, was or happens. */
const GRAMMAR = new Set(
  "a after all also always an and any at before but by d dislike do don each every for from hate i if in into it just like love me more most my never no not of on only or other please prefer rather t take than the to too until want wants when with without would you your".split(
    " "
  )
)

/** How a wish starts: "Keep …", "Never …", "No …", "I prefer …". Nothing else is told as one. */
const WISH =
  /^(?:(?:please|also|and|but|always|only|just|on \p{L}+)[\s,]+)*(?:(?:do not|don['’]?t|never)\b|(?:no|at most|less|short|keep|write|use|make|start|begin|end|close|finish|open|sign|answer|reply|respond|send|propose|schedule|reschedule|plan|avoid|summarize|translate|spell|greet|call me|email|mail|text|take|put|leave)\b|i(?:\s+(?:always|really|only|also|just))*\s+(?:like|love|prefer|hate|dislike|avoid|want(?!\s+(?:to|out)\b)|would (?:like|rather|prefer)|(?:do not|don['’]?t|never)\s+(?:like|want(?!\s+to\b)|take|do))\b|i['’]?d (?:like|rather|prefer)\b|$)/iu
const PEOPLE =
  "(?:clients?|colleagues?|customers?|every(?:body|one)|people|some(?:body|one))"
/** "Short mails to customers" is about the mails. "I hate long calls with customers" is not. */
const ABOUT_SOMEBODY = new RegExp(
  `(?<!\\b(?:to|for|with|when|if)\\s)\\b${PEOPLE}\\b|\\bwith\\s+some(?:body|one)\\b|\\b(?:love|hate|dislike|avoid|never|not|don['’]?t|no)\\b.*\\b${PEOPLE}\\b`,
  "iu"
)
/** "My mails" and "my mornings", but not "my first language" and "my colleague". */
const MINE =
  /\bmy\s+(?!(?:(?:short|long|first|formal|casual|simple)\s+)?(?:e?mails?|messages?|letters?|repl(?:y|ies)|answers?|texts?|drafts?|summar(?:y|ies)|sentences?|signature|name|greetings?|calendar|agenda|schedule|days?|weeks?|weekends?|mornings?|afternoons?|evenings?|nights?|lunch)\b)/iu
const SIGN_LANGUAGE = /\bsign language\b/iu
/** Names in small letters that are other words too, unless they stand where a month does. */
const NAME_TOO =
  /(?<!\b(?:after|before|by|every|from|in|until)\s)\b(?:april|august|june|may|march)\b/iu
/** An amount, a rate or an address. */
const AMOUNT_OR_ADDRESS =
  /[\p{Sc}%@/\\]|\p{L}{2}\.\p{L}|\d\s+(?:an?|per|each|every)\s/u
/** Two times are a wish. More numbers may be a phone number or a code. */
const MAX_NUMBERS = 2
const countNumbers = (text: string): number =>
  tokenize(text).filter((word) => /^\d/u.test(word) || NUMBER_WORDS.has(word))
    .length

/** Said of writing. "Mark" alone may be a name, and "contraction" has the stem of a contract. */
const MARKS =
  /\b(?:(?:exclamation|question|quotation) (?:marks?|points?)|contractions?)\b/giu

// How the owner wants a mail opened or signed is there to be written in it: those words are no
// secret, and neither is the name the owner goes by.
const DICTATES =
  /\b(?:sign\b[^.\n]{0,40}?|(?:greet|start|open|begin|end|close|finish)\b[^.\n]{0,30}?\b(?:e-?mails?|mails?|messages?|letters?|repl(?:y|ies)|texts?|drafts?)\b[^.\n]{0,20}?)\b(?:with|as|saying)\b:?[ \t]{1,3}/giu
const QUOTED = /^["“][^"”\n]{1,80}["”]/u
/** "Sign with my sister Dana" gives no words to write. */
const WORDING = /^["“\p{Lu}]/u
const DICTATED_END =
  /[.!?](?=\s|$)|[;(\n]|,\s{0,3}(?:\p{Ll}|I\b)|\s(?:[-–—]\s|(?:I|(?<![Aa]ll )my|because|since|and|as|but|so|when|if|unless|or|while|who|whose|which|though|although|until)\b)/u
const OWN_NAME =
  /\b(?:[Cc]all me|[Mm]y name(?: is|['’]s)|[Ii] go by|[Ii](?: am|['’]m) called)\s{1,3}["“]?(\p{Lu}[\p{L}\p{M}'’-]*(?:[ \t]{1,3}\p{Lu}[\p{L}\p{M}'’-]+){0,2})/gu

function dictatedLength(text: string): number {
  if (!WORDING.test(text)) return 0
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
  GRAMMAR.has(word) ||
  WISHED.has(singular(word)) ||
  WISHED_STEMS.has(stemOf(word)) ||
  isDay(singular(word)) ||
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

const isWishful = (sentence: string): boolean =>
  WISH.test(sentence) &&
  // One "I", where the wish starts, or two reasons could hide behind it.
  (sentence.match(/\bi\b/giu)?.length ?? 0) <= 1 &&
  (!/\bi\b/iu.test(sentence) || /^\W*(?:\w+\W+){0,3}?i\b/iu.test(sentence)) &&
  !ABOUT_SOMEBODY.test(sentence) &&
  tokenize(sentence).every(isWished)

/** Whether a memory says only how to write or when to meet. */
function isWish(memory: string): boolean {
  const said = readable(memory)
  const text = withoutDictated(said)
    .replace(MARKS, "emoji")
    .replace(/\bsign off\b/giu, "sign")
    .replace(/\b([ap])\.m\b\.?/giu, "$1m")
  const sentences = text
    .split(/[.!?;]+(?=\s|$)|\n/u)
    .map((sentence) => sentence.trim())
  return (
    /\p{L}/u.test(said) &&
    sentences.every(isWishful) &&
    !MINE.test(text) &&
    !SIGN_LANGUAGE.test(text) &&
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
