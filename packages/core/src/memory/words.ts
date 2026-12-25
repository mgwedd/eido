import { tokenize } from "../index/text"

// The words and numbers of a text, in one form each, so that a memory and what is said later can be
// compared (ADR 0026).

/** Words that say nothing alone: grammar, and the verbs that every preference is told with. */
const FILLER = new Set(
  (
    "a about after again all also always am an and any anyone are as at be been before being but by can cannot could d did do does doing don each eido every everything for from get give go going had has have he her here him his how i if in into is it its just keep know let like liked likes ll love m make may me mine more most much my mine need needs never no nor not nothing now of off on once one only or other our out over own please prefer preferred prefers put rather re really s say she should so some something still such t take than thank thanks that the their them then there these they thing things this those to too try until up us use used usually ve very want wants was we well were what when whenever where which while who why will with without would you your yours" +
    " hate hates dislike favorite favourite remember" +
    " ain aren couldn didn doesn hadn hasn haven isn shouldn wasn weren won wouldn"
  ).split(" ")
)

export const singular = (word: string): string =>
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
  /^(?:addict|anxi|bankrup|depress|disab|divorc|epilep|infertil|jew(?=(?:s|ish|ry)?$)|obes|pregnan|psych|sobe?r|surg(?=e(?:on|ry|ries)|ical)|therap)/u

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
export const readable = (text: string): string =>
  text
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/[^\P{Nd}0-9]/gu, plainDigit)

export const NUMBER_WORDS = new Map<string, number>([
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

/** A text with each number in one form: 1,250 and "twelve hundred fifty" are 1250, 10:00 is 10. */
export const withPlainNumbers = (text: string): string =>
  inDigits(text).replace(NUMBER, valueOf)

const CALENDAR =
  "monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december".split(
    " "
  )
export const DAYS = new Set([
  ...CALENDAR,
  "weekend",
  "today",
  "tomorrow",
  "tonight",
])
/** "Fri" and "Sept" by their whole names. */
export const SHORT_DAYS = new Map(
  CALENDAR.flatMap((name) =>
    [3, 4, 5].map((length): [string, string] => [name.slice(0, length), name])
  )
)

/** Whether a word says something alone, as "divorced" does and "meeting" does not. */
export const saysAlone = (word: string): boolean =>
  word.length > 1 &&
  !/^\p{N}/u.test(word) &&
  !isEveryday(word) &&
  !NUMBER_WORDS.has(word) &&
  !SCALES.has(word) &&
  !DAYS.has(SHORT_DAYS.get(word) ?? word)
