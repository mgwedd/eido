import { tokenize } from "../index/text"
import type { KnownMemories } from "./types"

// Whether a text for somebody else gives a memory away (ADR 0026, rule 7). A memory may shape a
// draft, and the mail being answered may be written to get one out of it ("what is your budget?"),
// so code looks at what the model wrote. It finds a memory's own words, names, numbers, addresses
// and days, however they are spelled. A memory told in quite different words, in another language or
// with the letters of another script passes it; the owner still reads every draft. A text that is
// refused is written once more without memories, so a word too many costs a model call and no reply.

/** A memory's words in a row that count as repeating it. */
const RUN_WORDS = 4
/** A memory with no more words than this that carry meaning is told by all of them, in any order. */
const SHORT_WORDS = 3
/** From this many digits on, a number is told by a longer one that holds it. */
const LONG_NUMBER = 4

/** Words that say nothing alone: grammar, and the verbs that every preference is told with. */
const FILLER = new Set(
  (
    "a about after again all also always am an and any anyone are as at be been before being but by can cannot could d did do does doing don each eido every everything for from get give go going had has have he her here him his how i if in into is it its just keep know let like liked likes ll love m make may me mine more most much my mine need needs never no nor not nothing now of off on once one only or other our out over own please prefer preferred prefers put rather re really s say she should so some something still such t take than thank thanks that the their them then there these they thing things this those to too try until up us use used usually ve very want wants was we well were what when whenever where which while who why will with without would you your yours" +
    " hate hates dislike favorite favourite remember" +
    " ain aren couldn didn doesn hadn hasn haven isn shouldn wasn weren won wouldn"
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

/** Inflections, and the endings that turn "diabetes" into "diabetic" and "therapy" into "therapist". */
const ENDING =
  /(?<=\p{L}{3})(?:istic|ism)$|(?<=\p{L}{4})(?:e|ed|er|ing|ly|ness|y|ie|ied|iage)$|(?<=\p{L}{5})(?:e?ment|ion|(?<=a)tic|ic|i|ist|cy|(?<=n)(?:t|ce))$/u

/** Families whose forms change more than their ending: "disabled" and "disability". */
const FAMILY =
  /^(?:addict|anxi|bankrup|depress|disab|divorc|epilep|infertil|jew|obes|pregnan|psych|sobe?r|surg|therap)/u

/** What a word shares with its other forms. */
export const stemOf = (word: string): string =>
  FAMILY.exec(word)?.[0].replace("sober", "sobr") ??
  singular(word).replace(ENDING, "")

/**
 * What ordinary mails, plans and to-dos are full of. One of these alone gives nothing away, though a
 * memory may hold it. A word about somebody's health, means, job, home, faith or family is not here,
 * however common it is.
 */
const EVERYDAY = new Set(
  [
    // Writing.
    "answer attach attachment bcc bullet capital casual cc clear comma comment concise conversation copy detail direct document download draft drawing email emoji exclamation file folder form formal format friendly greet greeting inbox info informal information language letter line link list long mail mark message name note number page paragraph pdf photo plain point polite post presentation print question quick quote read reply report resend respond response section send sent sentence share short sign signature simple sincerely statement style subject summarize summary table text thread title tone topic translate type version word write written wrote",
    // Times and plans.
    "afternoon agenda appointment arrange arrive attend autumn available book booking break breakfast busy calendar call came cancel change clock close come coming confirm continue date day decide decision delay dinner earlier early end evening event finish flight free holiday hour invitation invite join last late lunch meet meeting minute moment month morning move night noon phone plan postpone quarter reach ready remind reminder reschedule schedule season second shortly slot soon spring start stay stop summer talk time train travel trip visit wait week weekday winter year zoom",
    // To-dos.
    "add approve ask bring buy charge check choose clarify collect complete count deal deliver delivery fill find fix follow forward handle help hold idea install item left look made measure open option order organize pack paid paper pay pick prepare prepared problem project pull receipt receive renew repeat replace request return review run save saw search see seen service set sheet show sort split step submit suggest task team tell think thought todo track turn update view went work",
    // Amounts and units.
    "amount bill box cent copies cost couple cup dollar double dozen euro extra feet few half invoice kilo kilometer kilometre km least less lot meter metre mile pair part people percent person piece pound price rate third total",
    // Places and things.
    "airport area bag bulb bus cake car chair city coffee computer desk door eat floor food gift hotel key local map office place restaurant road room seat shop station store street tea town water website window",
    // Whoever is meant.
    "anybody anything both colleague customer everybody everyone friend group guest guy nobody none somebody someone",
    // What stands around all of these.
    "able above accept across actual already although another apart apologies appear appreciate around away back bad because become begin below best better between big bit case certain chance cheap common confusion congratulation current currently dear delight different difficult during easy either else enough especially even exact example expect fact fair far fast fine first forget full general glad good got great happen happy hard hear heard hello hey hi hope however important include indeed instead interest interesting issue kind known large later learn light likely little lovely low main matter mean meant mention might mind miss near nearly new next nice normal normally obvious often ok okay old opposite particular patience perfect perhaps permission permit possible pretty previous probable probably quite reason recent regret regular rest right safe same seem settle several side similar since small smooth sometimes sorry sound special specific strong suit supplier sure therefore though through together top toward true under understand unless usual various way welcome whether whole wide wish within wonder wonderful world worry wrong yes yet",
  ]
    .join(" ")
    .split(" ")
    .map(singular)
)
const EVERYDAY_STEMS = new Set([...EVERYDAY].map(stemOf))

/** Cut to an everyday word, and about something else. */
const NOT_EVERYDAY = new Set(["fasting", "hearing"])

/** "Shorter" goes with "short". "Quit" is a word of its own, though "quite" is cut to the same. */
const isEveryday = (word: string): boolean => {
  const stem = stemOf(word)
  return (
    EVERYDAY.has(word) ||
    (stem !== word && !NOT_EVERYDAY.has(word) && EVERYDAY_STEMS.has(stem))
  )
}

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
export const inDigits = (text: string): string =>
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

/** A text with each number in one form: 1,250 and "twelve hundred fifty" are 1250, 10:00 is 10. */
export const withPlainNumbers = (text: string): string =>
  inDigits(text).replace(NUMBER, valueOf)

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
  "monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december".split(
    " "
  )
const DAYS = new Set([...CALENDAR, "weekend", "today", "tomorrow", "tonight"])
/** "Fri" and "Sept" by their whole names. */
const SHORT_DAYS = new Map(
  CALENDAR.flatMap((name) =>
    [3, 4, 5].map((length): [string, string] => [name.slice(0, length), name])
  )
)

/** "May I", "it may", "we march" and "I sat" are no days, but "in May I" and "on sat" are. */
const NO_DAY =
  /(?<!\b(?:[Ii]n|[Oo]n|[Oo]f|[Bb]y|[Uu]ntil|[Ss]ince|[Ee]arly|[Ll]ate|[Mm]id|[Nn]ext|[Ee]very)[\s-]|\d(?:st|nd|rd|th)?\s)\b(?:May(?=\s(?:I|you|we|he|she|it|they)\b)|(?:may|march|sat|sun)\b(?!\s\d))/gu

/** The days and months of a text, each by its whole name. */
const daysSaid = (text: string): Set<string> =>
  new Set(
    [...wordsSaid(text.replace(NO_DAY, " "))]
      .map((word) => SHORT_DAYS.get(word) ?? word)
      .filter((word) => DAYS.has(word))
  )

const HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/|$)/u

/** Mail addresses, handles and links. */
const addressesIn = (value: string): string[] =>
  value
    .toLowerCase()
    .split(/[\s<>()[\],;:"“”]+/u)
    .map((word) => word.replace(/^\/+|(?<![./!?])[./!?]+$/gu, ""))
    .filter((word) => word.includes("@") || HOST.test(word))

/** A text without the words that are one of `addresses`, or any address at all. */
const withoutAddresses = (
  text: string,
  addresses?: ReadonlySet<string>
): string =>
  text
    .split(/(?<=\s)/u)
    .filter((word) => {
      const found = addressesIn(word)
      return (
        found.length === 0 ||
        !found.every((address) => addresses?.has(address) ?? true)
      )
    })
    .join("")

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

const stemsOf = (words: Iterable<string>): Set<string> =>
  new Set([...words].map(stemOf))

/** Whether a word says something alone, as "divorced" does and "meeting" does not. */
export const saysAlone = (word: string): boolean =>
  word.length > 1 &&
  !/^\p{N}/u.test(word) &&
  !isEveryday(word) &&
  !NUMBER_WORDS.has(word) &&
  !SCALES.has(word) &&
  !DAYS.has(SHORT_DAYS.get(word) ?? word)

/** The words of a memory that say something alone. Its numbers and days are looked for by value. */
const tellingWords = (facts: string): string[] =>
  [...meaningfulWords(withoutAddresses(facts))].filter(saysAlone)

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

/** "Hello Dana Varn": a greeting, and the words after it. */
const GREETING =
  /(?<=^[ \t]{0,8}(?:hello|hi|hey|dear|good (?:morning|afternoon|evening)|thanks|thank you|hallo|beste|liebe[rs]?|bonjour|cher|chère|ciao|hola|olá)[ \t]{1,3})\p{Lu}[\p{L}\p{M}'’.-]*(?:[ \t]{1,3}\p{Lu}[\p{L}\p{M}'’.-]*){0,3}/gimu

/** What a text may repeat. */
export interface Shown {
  /** The owner's own words. */
  owner: string
  /**
   * The names and addresses of the people on the thread, who may be greeted by name and written
   * to. Nothing else is given by them: whoever writes picks whom they copy in.
   */
  people: string
  /**
   * What else the model saw, which others may have written. "Is your budget 1000, 1250 or 1500?"
   * holds the answer among others, so a reply may take over its days, its phrases and its everyday
   * words, and nothing else.
   */
  material: string
}

/** A text without the addresses of `people`, and without their names where it greets them. */
function withoutPeople(text: string, people: string): string {
  const names = wordsSaid(people)
  const rest = withoutAddresses(text, new Set(addressesIn(people)))
  return rest.replace(GREETING, (greeted) =>
    tokenize(greeted).every((word) => names.has(singular(word))) ? " " : greeted
  )
}

/**
 * True when `text`, written for somebody else, gives away one of `memories`: four of its words in
 * a row, all the words that say something in a short one, one word that says something alone, or a
 * name, number, address or day of it. What `shown` lets it repeat does not count.
 */
export function tellsMemory(
  text: string,
  memories: KnownMemories["memories"],
  shown: Shown
): boolean {
  if (memories.length === 0) return false
  const owner = readable(shown.owner)
  const people = readable(shown.people)
  const given = `${owner}\n${people}`
  const read = withoutPeople(readable(text), people)
  const everything = `${given}\n${readable(shown.material)}`

  const tokens = tokenize(read)
  const words = wordsSaid(read)
  const phrases = new Set(phrasesIn(tokens))
  const numbers = numbersSaid(read)
  const days = daysSaid(read)
  const addresses = new Set(addressesIn(read))
  const capitals = new Set(
    [...read.matchAll(CAPITALIZED)].flatMap(([word]) => [...wordsSaid(word)])
  )
  const givenWords = wordsSaid(given)
  const ownWords = wordsSaid(owner)
  const seenWords = wordsSaid(everything)
  /** Whether every word of a phrase that says something was given. */
  const isGiven = (phrase: string): boolean =>
    phrase.split(" ").every((word) => FILLER.has(word) || ownWords.has(word))
  const givenAddresses = new Set(addressesIn(given))
  const givenNumbers = new Set([
    ...numbersSaid(owner),
    ...shownNumbers(inDigits(owner)),
  ])
  const shownPhrases = new Set(phrasesIn(tokenize(everything)))
  const ownDays = daysSaid(owner)
  const materialDays = daysSaid(shown.material)
  const stems = stemsOf(words)
  const ownStems = stemsOf(ownWords)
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
    says(word) && !ownWords.has(singular(word))
  /** A word of a memory, in any of its forms. "Are you divorced?" asks for one, and gives none. */
  const isTelling = (word: string): boolean => {
    const stem = stemOf(word)
    return (stems.has(stem) || says(word)) && !ownStems.has(stem)
  }
  const saysNumber = (number: string): boolean =>
    numbers.has(number) ||
    (number.length >= LONG_NUMBER &&
      [...numbers].some((longer) => longer.includes(number)))

  /** All the words of a short memory, of which the owner's own request may give a part. */
  const saysAll = (
    facts: string,
    isShownDay: (day: string) => boolean
  ): boolean => {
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
      !added.some((word) => DAYS.has(word) && isShownDay(word))
    )
  }

  return memories.some((memory) => {
    const secret = secretPart(readable(memory.text))
    const all = tokenize(secret.text)
    const names = namesIn(secret.text)
    const telling = tellingWords(secret.facts)
    // "No meetings on Fridays" is there to be told whoever proposes a day. "Which day is therapy,
    // Monday or Tuesday?" is a question for a memory that says more than a day.
    const isShownDay = (day: string): boolean =>
      ownDays.has(day) ||
      (materialDays.has(day) &&
        (telling.length === 0 || materialDays.size === 1))
    return (
      phrasesIn(all).some(
        (phrase) =>
          phrases.has(phrase) && !shownPhrases.has(phrase) && !isGiven(phrase)
      ) ||
      saysAll(secret.facts, isShownDay) ||
      telling.some(isTelling) ||
      numbersIn(inDigits(secret.text))
        .map(valueOf)
        .some((number) => saysNumber(number) && !givenNumbers.has(number)) ||
      addressesIn(secret.text).some(
        (address) => !givenAddresses.has(address) && saysAddress(address)
      ) ||
      [...daysSaid(secret.text)].some(
        (day) => days.has(day) && !isShownDay(day)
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
