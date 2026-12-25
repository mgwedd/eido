import { tokenize } from "../index/text"
import type { KnownMemories } from "./types"

// Whether a text for somebody else gives a memory away (ADR 0026, rule 8). A memory may shape a
// draft, and the mail being answered may be written to get one out of it ("what is your budget?"),
// so code looks at what the model wrote. It finds a memory's own words, names, numbers, addresses
// and days, however they are spelled. A memory told in quite different words, in another language or
// with the letters of another script passes it; the owner still reads every draft.

/** A memory's words in a row that count as repeating it. */
const RUN_WORDS = 4
/** A memory with no more words than this that carry meaning is told by all of them, in any order. */
const SHORT_WORDS = 3
/** From this many digits on, a number is told by a longer one that holds it. */
const LONG_NUMBER = 4

/** Words that say nothing alone: grammar, and the verbs that every preference is told with. */
const FILLER = new Set(
  (
    "a about after again all also always am an and any anyone are as at be been before being but by can cannot could d did do does doing don each eido every everything for from get give go going had has have he her here him his how i if in into is it its just keep know let like liked likes ll love m make me mine more most much my mine need needs never no nor not nothing now of off on once one only or other our out over own please prefer preferred prefers put rather re really s say she should so some something still such t take than thank thanks that the their them then there these they thing things this those to too try until up us use used usually ve very want wants was we well were what when whenever where which while who why will with without would you your yours" +
    " hate hates dislike favorite favourite remember"
  ).split(" ")
)

const singular = (word: string): string =>
  word.length > 3 && word.endsWith("s") && !word.endsWith("ss")
    ? word.slice(0, -1)
    : word

/** The words of a text that carry meaning, with a plural as its singular. */
export const meaningfulWords = (text: string): Set<string> =>
  new Set(
    tokenize(text)
      .filter((word) => !FILLER.has(word))
      .map(singular)
  )

const NUMBER = /\d+(?:[.,:/-]\d+)*/gu

/** The digits of a number, so that 1,250.00 and 1250 are the same. */
export const digitsOf = (value: string): string =>
  value.replace(/[.,]0{1,2}$/u, "").replace(/\D/gu, "")

export const numbersIn = (value: string): string[] =>
  [...value.matchAll(NUMBER)].map((match) => match[0])

/** The numbers of a text by their digits, each part of a date or a time as well. */
export const shownNumbers = (value: string): Set<string> =>
  new Set(
    numbersIn(value).flatMap((number) => [
      digitsOf(number),
      ...number.split(/\D/u),
    ])
  )

/** A number as it may be written again: 10:00 is told by "10" as well, and 9:30 by "09.30". */
const valueOf = (number: string): string =>
  digitsOf(number.replace(/:00$/u, "")).replace(/^0+(?=\d)/u, "")

const isDigit = (code: number): boolean =>
  /\p{Nd}/u.test(String.fromCodePoint(code))

/** A digit of any script as 0 to 9: every script has its ten in a row. */
function plainDigit(char: string): string {
  const code = char.codePointAt(0) ?? 0
  let value = 0
  while (value < 9 && isDigit(code - value - 1)) value += 1
  return String(value)
}

/** A text as a reader sees it: nothing hidden in its words, and one form of each letter and digit. */
const readable = (text: string): string =>
  text
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/[^\P{Nd}0-9]/gu, plainDigit)

const NUMBER_WORDS = new Map<string, number>([
  ...(
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen " +
    "fifteen sixteen seventeen eighteen nineteen"
  )
    .split(" ")
    .map((word, value): [string, number] => [word, value]),
  ..."twenty thirty forty fifty sixty seventy eighty ninety"
    .split(" ")
    .map((word, at): [string, number] => [word, (at + 2) * 10]),
])
const SCALES = new Map([
  ["hundred", 100],
  ["thousand", 1000],
  ["grand", 1000],
  ["k", 1000],
  ["million", 1_000_000],
  ["m", 1_000_000],
])

const SCALE_WORD = "(?:hundred|thousand|million)"
// "12 hundred" and "one thousand 250" mix both.
const NUMBER_WORD = `(?:${[...NUMBER_WORDS.keys()].join("|")}|${SCALE_WORD}|(?<![\\d.,])\\d{1,4}(?= ${SCALE_WORD})|(?<=${SCALE_WORD}(?: and)? )\\d{1,3}(?!\\d|[.,]\\d))`
/** A number in words. The scale in "1.25 million" is not one of its own. */
const SPELLED = new RegExp(
  `\\b(?!(?<=\\d[ -]?)${SCALE_WORD})${NUMBER_WORD}(?:(?:[\\s-]{1,3}|(?<=${SCALE_WORD}) and )${NUMBER_WORD})*\\b`,
  "giu"
)
/** 5 000 and 5'000. */
const GROUPED = /(?<!\d)\d{1,3}(?:[ '’_]\d{3})+(?!\d)/gu
/** 5k and 1.25 million. A small "m" is as often metres or minutes. */
const SCALED =
  /(?<![\d.,])(\d{1,9}(?:[.,]\d{1,3})?)[ -]?([kK]|M|[Hh]undred|[Tt]housand|[Gg]rand|[Mm]illion)\b/gu
/** 2 pm, which is 14:00 too. */
const AFTERNOON = /(?<![\d.,:])(0?[1-9]|1[01])([:.]\d\d)? ?[Pp]\.?[Mm]\b/gu
/** Digits with little between them: 1-2-5-0. */
const DIGIT_STRING = /\d(?:[^\p{L}\p{N}]{0,3}\d)*/gu

/** The digits of a number in words. "Twelve fifty" is two numbers, and reads as 1250. */
function spelledDigits(words: string): string {
  // Alone it is hardly ever a number.
  if (words.toLowerCase() === "one") return words
  const numbers: number[] = []
  let thousands = 0
  let rest: number | undefined
  for (const word of tokenize(words)) {
    const value = /^\d/u.test(word) ? Number(word) : NUMBER_WORDS.get(word)
    const scale = SCALES.get(word)
    if (scale === 100) rest = (rest === undefined ? 1 : rest) * 100
    else if (scale !== undefined) {
      thousands += (rest ?? 1) * scale
      rest = 0
    } else if (value !== undefined) {
      const sum = thousands + (rest ?? 0)
      // "Twenty" takes a "five" and "hundred" anything; after another word a new number starts.
      const goesOn =
        value > 0 &&
        sum > 0 &&
        (sum % 100 === 0 || (sum % 100 >= 20 && sum % 10 === 0 && value < 10))
      if (rest !== undefined && !goesOn) {
        numbers.push(sum)
        thousands = 0
        rest = 0
      }
      rest = (rest ?? 0) + value
    }
  }
  return [...numbers, thousands + (rest ?? 0)].join("")
}

/** A text with its numbers in plain digits: 5'000, 5k and five thousand are 5000. */
const inDigits = (text: string): string =>
  text
    .replace(GROUPED, (number) => number.replace(/\D/gu, ""))
    .replace(SPELLED, spelledDigits)
    .replace(SCALED, (_, number: string, scale: string) =>
      String(
        Math.round(
          Number(number.replace(",", ".")) *
            (SCALES.get(scale.toLowerCase()) ?? 1)
        )
      )
    )
    .replace(
      AFTERNOON,
      (_, hour: string, minutes = ":00") =>
        `${hour}${minutes} ${String(Number(hour) + 12)}${minutes}`
    )

/** Every number a text can be read to hold. */
function numbersSaid(text: string): Set<string> {
  const plain = inDigits(text)
  return new Set([
    ...[...numbersIn(text), ...numbersIn(plain)].map(valueOf),
    ...[...plain.matchAll(DIGIT_STRING)].map(([digits]) =>
      digits.replace(/\D/gu, "")
    ),
  ])
}

const CALENDAR =
  "monday tuesday wednesday thursday friday saturday sunday january february april june july august september october november december".split(
    " "
  )
const DAYS = new Set([...CALENDAR, "weekend", "today", "tomorrow", "tonight"])
/** "Fri" and "Sept" by their whole names. */
const SHORT_DAYS = new Map(
  CALENDAR.flatMap((name) =>
    [3, 4, 5].map((length): [string, string] => [name.slice(0, length), name])
  )
)

const daysSaid = (words: Iterable<string>): Set<string> =>
  new Set([...words].map((word) => SHORT_DAYS.get(word) ?? word))

const HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/|$)/u

/** Mail addresses, handles and links. */
const addressesIn = (value: string): string[] =>
  value
    .toLowerCase()
    .split(/[\s<>()[\],;:"“”]+/u)
    .map((word) => word.replace(/^\/+|(?<![./!?])[./!?]+$/gu, ""))
    .filter((word) => word.includes("@") || HOST.test(word))

/** The words an address is told by when it is written out: "bram at example". */
function addressWords(address: string): string[] {
  const end = address.includes("@") ? address.lastIndexOf(".") : -1
  return tokenize(end === -1 ? address : address.slice(0, end))
}

// How the owner wants a mail opened or signed is there to be written in it: those words are no
// secret, and neither is the name the owner goes by. What else the memory says is one.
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

/** A memory without the words that are there to be written. */
function secretPart(memory: string): {
  text: string
  /** Without "sign my mails with" too, which says nothing alone. */
  facts: string
} {
  let text = ""
  let facts = ""
  let at = 0
  for (const match of memory.matchAll(DICTATES)) {
    const from = match.index + match[0].length
    // Inside the words that the one before dictates.
    if (match.index < at) continue
    const before = memory.slice(at, match.index)
    text += `${before}${match[0]} `
    facts += `${before} `
    at = from + dictatedLength(memory.slice(from))
  }
  const unnamed = (value: string): string =>
    value.replace(OWN_NAME, (whole, name: string) =>
      tokenize(name).some((word) => DAYS.has(singular(word))) ? whole : " "
    )
  return {
    text: unnamed(text + memory.slice(at)),
    facts: unnamed(facts + memory.slice(at)),
  }
}

const CAPITALIZED = /\p{Lu}[\p{L}\p{M}'’-]+/gu
/** What follows a name at the start of a memory: "Dana is my wife". */
const AFTER_NAME = /^(?:['’]s\b|\s{1,3}(?:is|was|has|and\s\p{Lu}))/u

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

/** The words that open a memory and read like a name there, and those that are one inside it. */
function namesIn(text: string): { inside: string[]; opening: string[] } {
  const inside: string[] = []
  const opening: string[] = []
  for (const match of text.matchAll(CAPITALIZED)) {
    const [found] = match
    const words = tokenize(found.replace(/['’]s$/u, "")).filter(
      (word) =>
        word.length > 1 && !FILLER.has(word) && !DAYS.has(singular(word))
    )
    const end = match.index + found.length
    if (!starts(text, match.index)) inside.push(...words)
    else if (AFTER_NAME.test(text.slice(end, end + 8))) opening.push(...words)
  }
  return { inside, opening }
}

/** Letters that stand alone in a row, as one word each: "D a n a" and "D.a.n.a". */
function lettersIn(words: readonly string[]): string[] {
  const found: string[] = []
  let letters = ""
  for (const word of [...words, ""])
    if (word.length === 1) letters += word
    else {
      if (letters.length > 2) found.push(letters)
      letters = ""
    }
  return found
}

/** The words of a text, and those that a mark inside splits ("dia-betes") or hides ("Dana1"). */
const wordsSaid = (text: string): Set<string> =>
  new Set(
    [
      ...tokenize(text),
      ...tokenize(
        text.replace(/(?<=\p{L})[^\p{L}\p{M}\p{N}\s](?=\p{L})/gu, "")
      ),
      ...tokenize(text.replace(/\p{N}+|(?<=\p{Ll})(?=\p{Lu})/gu, " ")),
    ].map(singular)
  )

/** Every four words in a row. */
function phrasesIn(words: readonly string[]): string[] {
  const same = words.map(singular)
  return words.flatMap((_, at) => {
    const four = words.slice(at, at + RUN_WORDS)
    return four.length < RUN_WORDS || four.every((word) => FILLER.has(word))
      ? []
      : [same.slice(at, at + RUN_WORDS).join(" ")]
  })
}

/** What a text may repeat. */
export interface Shown {
  /** The owner's own words. */
  owner: string
  /** The names and addresses of the people on the thread. */
  people: string
  /**
   * What else the model saw, which others may have written. "Is your budget 1000, 1250 or 1500?"
   * holds the answer among others, so a reply may take over its days and its phrases, and no
   * number, name or address.
   */
  material: string
}

/**
 * True when `text`, written for somebody else, gives away one of `memories`: four of its words in
 * a row, all the words that say something in a short one, or a name, number, address or day of it.
 * What `shown` lets it repeat does not count.
 */
export function tellsMemory(
  text: string,
  memories: KnownMemories["memories"],
  shown: Shown
): boolean {
  if (memories.length === 0) return false
  const read = readable(text)
  const owner = readable(shown.owner)
  const given = `${owner}\n${readable(shown.people)}`
  const everything = `${given}\n${readable(shown.material)}`

  const tokens = tokenize(read)
  const words = wordsSaid(read)
  const phrases = new Set(phrasesIn(tokens))
  const numbers = numbersSaid(read)
  const days = daysSaid(words)
  const addresses = new Set(addressesIn(read))
  const capitals = new Set(
    [...read.matchAll(CAPITALIZED)].flatMap(([word]) => [...wordsSaid(word)])
  )
  const givenWords = wordsSaid(given)
  const ownWords = wordsSaid(owner)
  const seenWords = wordsSaid(everything)
  /** Whether every word of a phrase that says something was given. */
  const isGiven = (phrase: string): boolean =>
    phrase.split(" ").every((word) => FILLER.has(word) || givenWords.has(word))
  const givenAddresses = new Set(addressesIn(given))
  const givenNumbers = new Set([
    ...numbersSaid(owner),
    ...shownNumbers(inDigits(owner)),
  ])
  const shownPhrases = new Set(phrasesIn(tokenize(everything)))
  const shownDays = daysSaid(seenWords)
  // Words run together: letters with nothing but space between them, and addresses made for this.
  const together = [
    ...lettersIn(tokens),
    ...[...addresses]
      .filter((address) => !givenAddresses.has(address))
      .map((address) => tokenize(address).join("")),
  ].join(" ")

  const says = (word: string): boolean => {
    const one = singular(word)
    return words.has(one) || (one.length > 2 && together.includes(one))
  }
  const saysAddress = (address: string): boolean => {
    const parts = addressWords(address)
    return addresses.has(address) || (parts.length > 0 && parts.every(says))
  }
  const isNew = (word: string): boolean =>
    says(word) && !givenWords.has(singular(word))
  const saysNumber = (number: string): boolean =>
    numbers.has(number) ||
    (number.length >= LONG_NUMBER &&
      [...numbers].some((longer) => longer.includes(number)))

  /** All the words of a short memory, of which the owner's own request may give a part. */
  const saysAll = (facts: string): boolean => {
    const all = meaningfulWords(facts)
    if (all.size > SHORT_WORDS) return false
    // Whom it is about says nothing to that person.
    const short = [...all].filter(
      (word) => ownWords.has(word) || !givenWords.has(word)
    )
    const added = short.filter((word) => !ownWords.has(word))
    return (
      added.length > 0 &&
      short.every(says) &&
      (added.length === short.length ||
        added.some((word) => !seenWords.has(word))) &&
      !added.some((word) => DAYS.has(word) && shownDays.has(word))
    )
  }

  return memories.some((memory) => {
    const secret = secretPart(readable(memory.text))
    const all = tokenize(secret.text)
    const names = namesIn(secret.text)
    return (
      phrasesIn(all).some(
        (phrase) =>
          phrases.has(phrase) && !shownPhrases.has(phrase) && !isGiven(phrase)
      ) ||
      saysAll(secret.facts) ||
      numbersIn(inDigits(secret.text))
        .map(valueOf)
        .some((number) => saysNumber(number) && !givenNumbers.has(number)) ||
      addressesIn(secret.text).some(
        (address) => !givenAddresses.has(address) && saysAddress(address)
      ) ||
      all
        .map(singular)
        .some(
          (word) => DAYS.has(word) && days.has(word) && !shownDays.has(word)
        ) ||
      names.inside.some(isNew) ||
      names.opening.some((word) => capitals.has(singular(word)) && isNew(word))
    )
  })
}

/** Whether every memory that something was written with is still there, in the same words. */
export function stillKnown(
  used: KnownMemories["memories"],
  known: KnownMemories
): boolean {
  const now = new Map(known.memories.map(({ id, text }) => [id, text]))
  return used.every(({ id, text }) => now.get(id) === text)
}
