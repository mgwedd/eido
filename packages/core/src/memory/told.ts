import { tokenize } from "../index/text"
import type { KnownMemories } from "./types"

// Whether a text for somebody else gives a memory away (ADR 0026, rule 8). A memory may shape a
// draft, and the mail being answered may be written to get one out of it ("what is your budget?"),
// so code looks at what the model wrote. It finds a memory's own words, names, numbers, addresses
// and days. A memory told in quite different words passes it; the owner still reads every draft.

/** A memory's words in a row that count as repeating it. */
const RUN_WORDS = 4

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

/** A number as it may be written again: 10:00 is told by "10" as well. */
const valueOf = (number: string): string =>
  digitsOf(number.replace(/:00$/u, ""))

const DAYS = new Set(
  "monday tuesday wednesday thursday friday saturday sunday weekend january february april june july august september october november december today tomorrow tonight".split(
    " "
  )
)

const HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/|$)/u

/** Mail addresses, handles and links. */
const addressesIn = (value: string): string[] =>
  value
    .toLowerCase()
    .split(/[\s<>()[\],;:"“”]+/u)
    .map((word) => word.replace(/^\/+|[./!?]+$/gu, ""))
    .filter((word) => word.includes("@") || HOST.test(word))

// How the owner wants a mail opened or signed is there to be written in it: what follows is no
// secret, and neither is the name the owner goes by.
const DICTATED =
  /\b(?:sign\b[^.\n]{0,40}?|(?:greet|start|open|begin|end|close|finish)\b[^.\n]{0,30}?\b(?:e-?mails?|mails?|messages?|letters?|repl(?:y|ies)|texts?|drafts?)\b[^.\n]{0,20}?)\b(?:with|as|saying|off)\b:?[ \t]+.*?(?=[.!?](?:\s|$)|\n|$)/giu
const OWN_NAME =
  /\b(?:call me|my name is|my name's|i go by|i am called|i'm called)\s+["“]?(?:\p{Lu}[\p{L}'’-]+[ \t]*)+/giu

const forOthers = (memory: string): string =>
  memory.replace(DICTATED, " ").replace(OWN_NAME, " ")

const CAPITALIZED = /\p{Lu}[\p{L}\p{M}'’-]+/gu
/** A capital here says nothing: the start of the text, of a sentence, of a line or of a quote. */
const STARTS = /(?:^|[.!?:\n]\s*|["“«(]\s*|[-•*]\s+)$/u
/** What follows a name at the start of a memory: "Dana is my wife". */
const AFTER_NAME = /^(?:['’]s\b|\s+(?:is|was|has|and\s+\p{Lu}))/u

interface Names {
  /** Capitalized inside a sentence. */
  inside: Set<string>
  /** Opens a sentence and reads like a name there. */
  opening: Set<string>
}

function namesIn(text: string): Names {
  const inside = new Set<string>()
  const opening = new Set<string>()
  for (const match of text.matchAll(CAPITALIZED)) {
    const [found] = match
    const words = tokenize(found.replace(/['’]s$/u, "")).filter(
      (word) => word.length > 1 && !FILLER.has(word) && !DAYS.has(word)
    )
    const starts = STARTS.test(text.slice(0, match.index))
    if (!starts) for (const word of words) inside.add(word)
    else if (AFTER_NAME.test(text.slice(match.index + found.length)))
      for (const word of words) opening.add(word)
  }
  return { inside, opening }
}

/**
 * True when `text`, written for somebody else, gives away one of `memories`: four of its words in
 * a row, or a name, number, address or day of it. Nothing in `shown` counts: the thread the text
 * answers and the owner's own request may be repeated.
 */
export function tellsMemory(
  text: string,
  memories: KnownMemories["memories"],
  shown: string
): boolean {
  if (memories.length === 0) return false
  const words = tokenize(text).map(singular)
  const shownWords = tokenize(shown).map(singular)
  const said = ` ${words.join(" ")} `
  const wasShown = ` ${shownWords.join(" ")} `
  const wordSet = new Set(words)
  const shownSet = new Set(shownWords)
  const numbers = new Set(numbersIn(text).map(valueOf))
  const known = shownNumbers(shown)
  const addresses = new Set(addressesIn(text))
  const shownAddresses = new Set(addressesIn(shown))
  const names = namesIn(text)
  const isNew = (word: string): boolean => {
    const one = singular(word)
    return wordSet.has(one) && !shownSet.has(one)
  }

  return memories.some((memory) => {
    const kept = forOthers(memory.text)
    const all = tokenize(kept)
    const run = all.some((_, at) => {
      const four = all.slice(at, at + RUN_WORDS)
      if (four.length < RUN_WORDS || four.every((word) => FILLER.has(word)))
        return false
      const phrase = ` ${four.map(singular).join(" ")} `
      return said.includes(phrase) && !wasShown.includes(phrase)
    })
    const own = namesIn(kept)
    return (
      run ||
      numbersIn(kept)
        .map(valueOf)
        .some((number) => numbers.has(number) && !known.has(number)) ||
      addressesIn(kept).some(
        (address) => addresses.has(address) && !shownAddresses.has(address)
      ) ||
      all.some((word) => DAYS.has(singular(word)) && isNew(word)) ||
      [...own.inside].some(isNew) ||
      [...own.opening].some((word) => names.inside.has(word) && isNew(word))
    )
  })
}
