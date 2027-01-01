import type { AccessHide } from "../generated/types"
import {
  escapeRegex as escape,
  exactFinder,
  foldCase,
  fullName,
  joined,
  LABEL_KIND,
  mayHold,
  nameWords,
} from "./exact"
import type { Found, PrivateLabel } from "./exact"
import { HIDDEN, asOne, findSecrets, secretsOf } from "./mask-secrets"
import type { MaskedItem, Secret } from "./mask-secrets"
import {
  BARE_LINK,
  MONEY,
  MONTH,
  foldKeepingPlace,
  foldText,
  latinLetters,
  onItsOwn,
  placesOf,
  plainLetters,
  sentences,
} from "./mask-text"
import type { Span } from "./mask-text"
import { isFirstName } from "./mask-words"

export {
  HIDDEN,
  askedFor,
  filedAs,
  holdsPassword,
  mentionsSecret,
  secretsOf,
} from "./mask-secrets"
export type { MaskedItem } from "./mask-secrets"
export { foldText, sentences } from "./mask-text"

// Takes the hidden kinds out of a text before a reader outside the Mac gets it (ADR 0023). The
// gate runs it on what leaves, and the owner's test bench runs the same function, so what they
// try is what happens. It works on patterns and on the names eido knows, so it errs towards
// hiding, and it is still a best effort: the screens say so. Passwords and sign-in codes go
// whatever the owner set.

export type HiddenKind = AccessHide | "secret"
/** `as` is what stands for a hidden person with the reader this is for (ADR 0025). */
export type AccessSegment =
  { text: string } | { hidden: HiddenKind; as?: string }

/** What makes a text sensitive without asking a model. */
export type SensitiveWords = {
  /** The owner's words for sensitive subjects, by subject. */
  terms: Readonly<Record<string, readonly string[]>>
  /** The owner's own patterns for them. */
  flags: readonly string[]
}

/** What a text for one reader needs besides `hide` to treat people right (ADR 0025). */
export type PeopleOptions = {
  /** What stands for whoever a hidden name, address or number is; undefined leaves it hidden. */
  standFor?: (value: string) => string | undefined
  /** Names that show whatever is hidden: the owner's list (`namesShown`). */
  shown?: readonly string[]
  /** The letters in the reader's stand-ins: what looks like one in a text did not come from eido. */
  letters?: string
}

type Finds = Pick<SensitiveWords, "terms"> & PeopleOptions

export type MaskOptions = Finds & {
  hide: readonly AccessHide[]
  /** The owner's own patterns for sensitive subjects, beside their words. */
  flags?: SensitiveWords["flags"]
  /** The people and companies on the item, as eido knows them. */
  names?: readonly string[]
  /**
   * The subject or title the text stands under. "Your sign-in code" over a bare "4829" is what says
   * that the number is one.
   */
  under?: string
  /**
   * Every part of the item the text is a part of. A password that only another part gives away is
   * hidden here too: "Re: x" over "the wifi password is x". Hand in the same list for each part.
   */
  item?: MaskedItem
  /** Passwords that something else in the same answer or thread gives away, from `secretsOf`. */
  given?: readonly string[]
  /**
   * For whoever replaces only what has a label: a password is one wherever it stands. Without this,
   * one that is told elsewhere and is a part of a hidden name or address here is hidden as that. A
   * stranger can call anybody's name a password, and an item must not read differently for it.
   */
  secretsFirst?: true
  /** The owner's own patterns, by name. */
  patterns?: Readonly<Record<string, string>>
  /**
   * What to write for a detail found whole, so that it can be put back into an answer. Without it,
   * and for a password, a code or a guess at where something starts and ends, the reader gets only
   * the kind of thing that was there.
   */
  standIn?: (label: PrivateLabel, value: string) => string
  /**
   * A hidden amount or date gets its label only where this asks for it: those are mostly left out,
   * and a reader who needs them back asks.
   */
  label?: readonly ("amount" | "date")[]
}

/** The owner's words for sensitive subjects as one pattern, or undefined when there are none. */
function termPattern(terms: MaskOptions["terms"]): RegExp | undefined {
  const words = Object.values(terms)
    .flat()
    .map((term) => term.trim())
    .filter((term) => term !== "")
  if (words.length === 0) return undefined
  const any = words.map(escape).join("|")
  return new RegExp(
    [
      // Beside a letter of another script a word still stands alone, so \b counts too.
      `(?:(?<![\\p{L}\\p{N}])|\\b)(?:${any})(?:(?![\\p{L}\\p{N}])|\\b)`,
      ...words.map((word) => onItsOwn(word, escape(word))),
    ].join("|"),
    "iu"
  )
}

/** Whether a text, as it stands, holds one of the owner's words or what one of their patterns finds. */
function sensitiveIn({
  terms,
  flags = [],
}: Pick<MaskOptions, "terms" | "flags">): (text: string) => boolean {
  const patterns = [
    termPattern(terms) ?? [],
    flags.map((source) => {
      try {
        return new RegExp(source, "i")
      } catch {
        // A malformed pattern of the owner's finds nothing.
        return []
      }
    }),
  ].flat(2)
  return (text) => patterns.some((pattern) => pattern.test(text))
}

/**
 * Whether a text, such as a title, is about one of the owner's sensitive subjects. This is the one
 * place that says so without a model, for what every tool lists, finds and answers from.
 */
export function sensitiveText(text: string, words: SensitiveWords): boolean {
  if (text === "") return false
  // Dropping an invisible character can join a word to the next one, so both are read.
  return [text, foldText(text)].some(sensitiveIn(words))
}

const NUMBERS: readonly RegExp[] = [
  /\b(?:account|acct|card|policy|case|booking|order|invoice|reference|ref|confirmation|member|membership|routing|iban|passport|licen[cs]e|vin|tracking|ending(?: in)?)\b(?:\s+(?:number|no\.?|id|code|ending(?: in)?|#))?\s*(?:[:#]\s*)?[A-Z0-9-]{0,20}\d[A-Z0-9-]{0,30}(?:[ ][A-Z0-9-]{0,20}\d[A-Z0-9-]{0,30}){0,8}/giu,
  /\b[A-Z]{2}\d{2}[ ]?(?:[A-Z0-9]{4}[ ]?){2,7}[A-Z0-9]{0,4}\b/g,
  /(?<![\d$\u20AC\u00A3\u00A5.,])\d{5,}(?![\d,])/g,
  /\b(?=[A-Z0-9-]{0,40}\d)(?=[A-Z0-9-]{0,40}[A-Z])[A-Z0-9][A-Z0-9-]{4,40}\b/g,
  // The end of a card or account number, as a bank shows it: VISA *4471, ...4471, xx-4471.
  /(?:[*\u2022\u00B7]{1,20}|(?<!\.)\.{2,20}|(?<![\p{L}\p{N}])x{1,20})[ -]?\d{4,6}(?![\d*])/giu,
  /\b(?:visa|mastercard|amex|maestro)\s{1,3}\d{4}\b/giu,
]

/** A run of digits as long as an account number. A date with its year is one as well. */
const LONG_RUN = /(?<![\d$\u20AC\u00A3\u00A5.,])\d(?:[ .-]?\d){7,}(?![\d,])/g

/** 2026-12-30, where it is no part of a longer number, code or word. */
const ISO_DATE =
  /(?<![\p{L}\p{N}_+#*$\u20AC\u00A3\u00A5]|[\p{N}\p{Lu}][-./,:])((?:19|20)\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?![\p{L}\p{N}_*]|[-./,:+][\p{N}\p{Lu}])/gu

/** The text with a sign for each character of such a date, where it is a day that exists. */
const withoutDates = (text: string): string =>
  text.replace(ISO_DATE, (match, year: string, month: string, day: string) =>
    // Day 0 of the next month is the last of this one.
    Number(day) <=
    new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()
      ? "<".repeat(match.length)
      : match
  )

/** The most digits beside dates in one run that still reads as dates: "2026-12-30 09:15". */
const BESIDE_DATES = 2

/** A name someone goes by online. Not a place or a time after an "at" sign: "@home". */
const HANDLE =
  /(?<![\p{L}\p{N}.@/])@(?!(?:home|work|school|noon|midnight|the|my|our|your)\b)\p{L}[\p{L}\p{N}_.-]{0,39}[\p{L}\p{N}_]/giu

const CONTACT: readonly RegExp[] = [
  /\b[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,62}){0,3}\.(?:com|org|net|io|co|us|uk|gov|edu|info|biz|app|dev|me|ai|invalid|example)\b(?:\/[^\s<>"']*)?/giu,
  /(?<![\d$\u20AC\u00A3\u00A5.,])(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)|\d{2,4})[ .-]\d{3,4}[ .-]?\d{3,4}(?!\d)/g,
  /(?<!\d)\d{3}[ .-]\d{4}(?!\d)/g,
  BARE_LINK,
  HANDLE,
]

const CODES =
  "usd|eur|gbp|cad|aud|nzd|chf|jpy|sek|nok|dkk|pln|czk|huf|inr|cny|hkd|sgd|zar|mxn|brl|kr"
const CURRENCY = `${CODES}|dollars?|euros?|pounds?|bucks|cents`
/** What a sum of money is said to be, for a figure that stands beside it with no sign. */
const SUM =
  "(?:counter-?)?offer(?:s|ed|ing)?|bids?|pric(?:e[ds]?|ing)|asking|rents?|rental|salary|wages?|budget|deposit|fees?|costs?|costing|paid|pays?|paying|quot(?:e[ds]?|ing)|invoiced?|worth|valued|sold|loan|mortgage|down ?payment|refund(?:ed)?|owe[sd]?|bonus"
/** What a figure counts or measures when it is no sum: a 10k run, a 4k screen, 3m of rope. */
const NOT_A_SUM =
  "(?! (?:runs?|races?|steps|tvs?|screens?|monitors?|videos?|cameras?|people|guests|seats|tickets|times|miles|km|wide|tall|long|high|deep|fence|hose|rope|of)\\b)"
/** A figure that reads as a sum: 450k, 1.2m, 450,000. Not a 401k. */
const FIGURE = `(?!401 ?k)(?:\\d{1,3}(?:[.,]\\d{3}){1,3}|\\d{1,4}(?:[.,]\\d{1,2})?(?: ?k|m| ?(?:mil|million|thousand)))(?![\\p{L}\\p{N}])${NOT_A_SUM}`
/** A plain figure, but not a year. */
const PLAIN = `(?!(?:19|20)\\d{2}(?!\\d))\\d{3,7}(?:[.,]\\d{2})?(?![\\d%:])${NOT_A_SUM}`
const EACH =
  "(?: ?/ ?| (?:a|an|per|each|every) )(?:month|mo|year|yr|week|wk|night|hour|hr)\\b"
const AMOUNTS: readonly RegExp[] = [
  MONEY,
  new RegExp(
    `\\b\\d[\\d.,]{0,20}(?:\\s?(?:k|m|million|billion|thousand))?\\s?(?:${CURRENCY})\\b`,
    "giu"
  ),
  /\b\d{1,3}(?:\.\d{1,3})?\s?(?:%|percent\b)/giu,
  new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${CODES}|rs)\\.?\\s?-?\\d[\\d.,]{0,20}(?:\\s?(?:k|m|million|thousand)\\b)?`,
    "giu"
  ),
  // Beside a word for a sum, on either side of it, or so much a month.
  new RegExp(
    `(?<![\\p{L}\\p{N}.,])(?=\\d)(?:(?<=\\b(?:${SUM})\\b[^\\n.!?]{1,30})${FIGURE}|${FIGURE}(?=[^\\n.!?\\d]{1,20}\\b(?:${SUM})\\b))`,
    "giu"
  ),
  new RegExp(
    `(?<![\\p{L}\\p{N}.,])(?=\\d)(?<=\\b(?:${SUM})(?: ?[:=]| (?:is|was|are|of|about|around|only|now|still)){0,4} ?)${PLAIN}`,
    "giu"
  ),
  new RegExp(
    `(?<![\\p{L}\\p{N}.,])(?=\\d)(?:${FIGURE}|${PLAIN})(?=${EACH})`,
    "giu"
  ),
]

const PAYS =
  "venmo|zelle|paypal|cash ?app|wir(?:e|ed|ing)|(?:e-?)?transfer(?:red|ring)?|pay(?:ing)?|send(?:ing)?|sent|(?:check|cheque) (?:for|of)"
/** Who is paid, for up to three words. After a word such as "by" comes a time or a place. */
const PAID =
  "(?: (?!(?:by|at|before|after|in|on|room|gate|unit|flight|until|till|around|page|ext|extension|version|about|from)\\b)[\\p{L}'\\u2019.]{1,20}){0,3}"
const PAY_ENDS =
  "(?=[.,;!?)]{0,2}(?:\\s*$|\\n)|[.,;!?)]\\s|\\s(?:for|to|by|on|via|from|today|tomorrow|tonight|now|and|before|with)\\b)"
/**
 * Sums that only a word for paying gives away, and figures with cents. They are no reason to leave a
 * number shown where amounts are, so they stand apart from the others.
 */
const PAYMENTS: readonly RegExp[] = [
  new RegExp(
    `(?<![\\p{L}\\p{N}.,])(?=\\d)(?<=\\b(?:${PAYS})${PAID} )(?<!\\bto )(?:${FIGURE}|${PLAIN})${PAY_ENDS}`,
    "giu"
  ),
  new RegExp(
    `(?<![\\d.,:/])(?!(?:19|20)\\d{2}\\.(?:0[1-9]|1[0-2]))\\d{3,7}\\.\\d{2}(?![\\d%]|\\.\\d)${NOT_A_SUM}`,
    "giu"
  ),
]

const DAY =
  "mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?"
const WHEN: readonly RegExp[] = [
  new RegExp(`\\b(?:${DAY})s?\\b`, "giu"),
  new RegExp(
    `\\b(?:${MONTH})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b|\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${MONTH})\\b(?:,?\\s+\\d{4})?|\\b(?:${MONTH})\\s+\\d{4}\\b`,
    "giu"
  ),
  /\b\d{4}-\d{2}-\d{2}(?:T[\d:.]{4,12}(?:Z|[+-]\d{2}:?\d{2})?)?/g,
  /\b\d{1,2}[/.]\d{1,2}(?:[/.]\d{2,4})?\b/g,
  /\b\d{1,2}(?::\d{2}){1,2}\s?(?:[ap]\.?m\.?)?|\b\d{1,2}\s?[ap]\.?m\b\.?/giu,
  /\b(?:today|tonight|tomorrow|yesterday|(?:this|next|last)\s+(?:week(?:end)?|month|year|morning|afternoon|evening|spring|summer|fall|autumn|winter))\b/giu,
  /(?<=\b(?:in|at|near|from|to|outside|behind)\s)\p{Lu}[\p{L}'\u2019-]+(?:\s+\p{Lu}[\p{L}'\u2019-]+){0,3}/gu,
]

// Day and month names are not people, apart from the few that also are (April, May, June, August).
const NOT_NAMES =
  "Mon|Monday|Tue|Tues|Tuesday|Wed|Wednesday|Thu|Thurs|Thursday|Fri|Friday|Sat|Saturday|Sun|Sunday|January|February|March|July|September|October|November|December"
// Bounded, since a run of capitals and hyphens can start a word at each of them.
const WORD = `(?!(?:${NOT_NAMES})s?\\b)\\p{Lu}[\\p{L}\\p{M}'\\u2019-]{1,60}`
/** One word of a name in the name of a file. */
const PART = `(?!(?:${NOT_NAMES})s?(?!\\p{L}))\\p{Lu}\\p{Ll}[\\p{L}\\p{M}]{0,60}`
/** Words that stand where a letter is signed, and are no name. */
const NO_SIGNATURE =
  "a|again|all|also|and|anyway|appreciate|as|awesome|both|bring|but|bye|call|can|cool|could|done|everybody|everyone|folks|for|friends?|from|good|got|great|guys|here|hope|i|if|in|is|it|just|later|let|lots?|loads|looking|maybe|much|no|noted|now|of|ok|okay|on|perfect|please|really|regards|see|send|sir|so|soon|sounds|sure|talk|team|that|the|then|there|this|to|today|tomorrow|tonight|too|until|very|we|will|wishes|would|yes|you"
const SIGNER = `(?!(?:${NO_SIGNATURE})(?!\\p{L}))\\p{L}[\\p{L}\\p{M}'\\u2019-]{1,30}`
const LINE_ENDS = "(?=[ \\t]{0,3}(?:\\n|$))"
const SAME_LINE = "[ \\t]{0,3}[,.!\\u2013\\u2014-]{0,3}[ \\t]{1,3}"
const NEXT_LINE =
  "[ \\t]{0,3}[,.!\\u2013\\u2014-]{0,3}[ \\t]{0,3}(?:\\n[ \\t]{0,3}){1,2}"
const THANKS = "\\b(?:thanks|thank you|thx|regards|cheers|sincerely)"
/** These are ordinary words as well, so only where they start a line or a sentence. */
const WARMLY =
  "(?:^|\\n|[.!?] )[ \\t]{0,3}(?:all the |all my |much |with |warm )?(?:best|love|yours|warmly|take care)"
const PEOPLE: readonly RegExp[] = [
  new RegExp(
    `\\b(?:Dr|Mr|Mrs|Ms|Mx|Prof|Rev|Judge|Officer|Aunt|Uncle)\\.?\\s+${WORD}(?:\\s+${WORD}){0,2}`,
    "gu"
  ),
  /\b(?:mom|mum|mother|dad|father|wife|husband|partner|sister|brother|son|daughter|girlfriend|boyfriend|grandma|grandpa)\b/giu,
  // Two or three capitalised words together, or one that does not start a sentence.
  new RegExp(`${WORD}(?:\\s+(?:de|la|van|von|der|of)?\\s?${WORD}){1,2}`, "gu"),
  new RegExp(`(?<=[\\p{Ll}\\d,;:&]\\s)${WORD}`, "gu"),
  // A name alone on a line, as a greeting or a signature.
  new RegExp(`(?<=^|\\n)\\s{0,8}${WORD}\\s*(?:,\\s*)?(?=\\n|$)`, "gu"),
  // Two or three in the name of a file: Dana_Whitlock, and Dana-Whitlock before its extension.
  new RegExp(`(?<!\\p{L})${PART}(?:_${PART}){1,2}(?!\\p{L})`, "gu"),
  new RegExp(
    `(?<!\\p{L})${PART}(?:-${PART}){1,2}(?=[\\p{L}\\p{N}_-]{0,60}\\.[a-z][a-z0-9]{1,3}\\b)`,
    "gu"
  ),
  // Where a letter is signed, in any case: "thanks, dana", or on the line after "best".
  new RegExp(
    `(?<=${THANKS}${SAME_LINE}|${WARMLY}[ \\t]{0,3}[,!\\u2013\\u2014-]{1,3}[ \\t]{1,3})${SIGNER}${LINE_ENDS}`,
    "giu"
  ),
  new RegExp(
    `(?<=(?:${THANKS}|${WARMLY})${NEXT_LINE})${SIGNER}(?: ${SIGNER})?${LINE_ENDS}`,
    "giu"
  ),
  HANDLE,
]

/**
 * Where a text holds these names or a part of one, in any case, with accents or without. Only for
 * words the text holds: an item may name hundreds of people.
 */
function namePlaces(names: readonly string[], given: string): Span[] {
  if (names.length === 0) return []
  const text = plainLetters(given)
  const folded = foldCase(text)
  const forms = names.flatMap((name) => {
    const words = nameWords(name)
    return [
      // As it is written too: an initial or an emoji in it would tell as much as the rest.
      {
        words: plainLetters(foldText(name)).trim().split(/\s+/u),
        between: "\\s+",
      },
      { words, between: "[\\s,._-]+" },
      // Run together as well, as in the name of a file or an account.
      ...[words.join(""), ...words].map((word) => ({
        words: [word],
        between: "",
      })),
    ]
  })
  const patterns = forms
    .filter(({ words }) => words.join("") !== "" && mayHold(folded, words))
    .map(({ words, between }) =>
      onItsOwn(
        words.join(" "),
        `${words.map(escape).join(between)}(?:['\\u2019]?s)?`,
        { digits: true }
      )
    )
  return [...new Set(patterns)].flatMap((pattern) =>
    placesOf(text, new RegExp(pattern, "giu"))
  )
}

/** Where a text holds one of these names, whole and with an "'s" that follows it. */
const placesOfNames = (text: string, names: readonly string[]): Span[] =>
  names.flatMap((name) => {
    const pattern = fullName(name)
    return pattern === undefined
      ? []
      : placesOf(
          plainLetters(text),
          new RegExp(
            `${pattern.source}(?:['\\u2019]s(?![\\p{L}\\p{N}]))?`,
            pattern.flags
          )
        )
  })

/** Only these names of a text, and everything else in it hidden. */
export function onlyNames(
  raw: string,
  names: readonly string[]
): AccessSegment[] {
  const text = foldText(raw)
  const out: AccessSegment[] = []
  let at = 0
  for (const { start, end } of placesOfNames(text, names).sort(
    (a, b) => a.start - b.start || b.end - a.end
  )) {
    if (start < at) continue
    if (start > at) out.push({ hidden: "people" })
    out.push({ text: text.slice(start, end) })
    at = end
  }
  if (at < text.length || out.length === 0) out.push({ hidden: "people" })
  return out
}

/** First names in a short title, which stand there without a sentence: "Dana dentist". */
const titleNames = (text: string): Span[] =>
  text.length > 60 ||
  /\S\s*\n\s*\S/u.test(text) ||
  text.split(/\s+/u).length > 7
    ? []
    : placesOf(
        plainLetters(text),
        /(?<![\p{L}\p{N}])\p{L}{2,20}(?:['\u2019]s)?(?![\p{L}\p{N}])/gu
      ).filter(({ start, end }) =>
        isFirstName(
          plainLetters(text.slice(start, end)).replace(/['\u2019]s$/u, "")
        )
      )

/** Something found, of one kind. */
type Mark = Span & { kind: HiddenKind }

/** The kinds in the order a stretch is named when two of them cover it. */
const FIRST: readonly HiddenKind[] = [
  "secret",
  "sensitive",
  "contact",
  "numbers",
  "amounts",
  "people",
  "when",
]

/** Every guess of the kinds asked for, in one form of the text. They can overlap. */
function guessesIn(text: string, options: MaskOptions): Mark[] {
  const hidden = new Set<AccessHide>(options.hide)
  const all = (kind: AccessHide, patterns: readonly RegExp[]): Mark[] =>
    hidden.has(kind)
      ? patterns.flatMap((pattern) =>
          placesOf(text, pattern).map((place) => ({ ...place, kind }))
        )
      : []
  const about = sensitiveIn(options)
  // A date is a kind of its own: with dates shown, the digits of one are not a number.
  const undated = hidden.has("when") ? text : withoutDates(text)
  const isDates = ({ start, end }: Span): boolean => {
    const beside = undated.slice(start, end)
    return (
      beside.includes("<") && beside.replace(/\D/g, "").length <= BESIDE_DATES
    )
  }
  return [
    hidden.has("sensitive")
      ? sentences(text)
          .filter((part) => about(part.text))
          .map((part) => ({
            kind: "sensitive" as const,
            start: part.at,
            end: part.at + part.text.trimEnd().length,
          }))
      : [],
    all("contact", CONTACT),
    all("numbers", NUMBERS),
    all("numbers", [LONG_RUN]).filter((run) => !isDates(run)),
    all("amounts", [...AMOUNTS, ...PAYMENTS]),
    all("when", WHEN),
    all("people", PEOPLE),
    hidden.has("people")
      ? titleNames(text).map((place) => ({ ...place, kind: "people" as const }))
      : [],
    plantedIn(text, options.letters).map((place) => ({
      ...place,
      kind: "people" as const,
    })),
  ].flat()
}

/** How a person's stand-in is written, whoever has it: [Person KQR26]. */
export const PERSON_STAND_IN = "\\[Person [A-Z]{3}\\d{2,9}\\]"

/** What could pass for a stand-in with these letters, in any case and with a part of it left out. */
export const likeStandIn = (letters: string): string =>
  `(?:\\[?person[\\s-]{0,4})?${escape(letters)}[\\s-]{0,4}\\d{1,9}\\]?`

/** Something in brackets, with a number that was left outside. */
const BRACKETED = /\[[^\][]{1,200}\](?:\s{0,4}\p{N}{1,9})?/gu
/** What stands in brackets, without its marks, its signs and what cannot be seen; each digit is a 0. */
const bareLetters = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/[^\p{L}\p{N}\u{1F110}-\u{1F1FF}]/gu, "")
    .replace(/\p{N}/gu, "0")
    .toUpperCase()
/** "[Person KQR0]" once it is bare, with a letter of another script in the place of any but one. */
function disguised(letters: string): (text: string) => boolean {
  const [person, own] = ["PERSON", letters].map((word) =>
    [...word].map((letter) => `[${letter}\\P{ASCII}]`).join("")
  )
  const pattern = new RegExp(`^(?:${person ?? ""})?${own ?? ""}0{1,9}$`, "u")
  return (text) => {
    const bare = bareLetters(text)
    return /[A-Z]/u.test(bare) && pattern.test(bare)
  }
}

/** What looks like one of the reader's stand-ins in a text that somebody else wrote. */
function plantedIn(text: string, letters: string | undefined): Span[] {
  if (letters === undefined) return []
  const isDisguised = disguised(letters)
  return [
    ...placesOf(text, new RegExp(likeStandIn(letters), "giu")),
    ...placesOf(text, BRACKETED).filter(({ start, end }) =>
      isDisguised(text.slice(start, end))
    ),
  ]
}

/** Whether a stretch of a text stands whole in one of these. */
function within(size: number, spans: readonly Span[]): (one: Span) => boolean {
  // How far the furthest one that covers each character goes.
  const reach = new Uint32Array(size)
  for (const { start, end } of spans)
    for (let i = start; i < end; i++) reach[i] = Math.max(reach[i] ?? 0, end)
  return ({ start, end }) => (reach[start] ?? 0) >= end
}

/** All that is found in a text, in places of the folded one. */
function findAll(raw: string, options: MaskOptions) {
  const folded = foldKeepingPlace(raw)
  const { text } = folded
  const hidden = new Set<AccessHide>(options.hide)
  const under = foldText(options.under ?? "")
  const names = (options.names ?? []).map(foldText)
  const given = [
    ...(options.item === undefined ? [] : secretsOf(options.item)),
    ...(options.given ?? []),
  ]
  const find = exactFinder({
    hide: hidden,
    names: options.names ?? [],
    patterns: options.patterns ?? {},
  })
  // An amount is a kind of its own: with amounts shown, the digits of one are not a number.
  const inAmount = within(
    text.length,
    hidden.has("amounts")
      ? []
      : AMOUNTS.flatMap((pattern) => placesOf(text, pattern))
  )
  // Folding can join two things that stood apart, so the text as given is read too.
  const both = <Place extends Span>(
    read: (form: string) => Place[]
  ): Place[] =>
    text === raw
      ? read(text)
      : read(text).concat(
          read(raw).map((each) => ({ ...each, ...folded.fold(each) }))
        )
  const found = both(find)
  const unasked = ({ label }: Found): boolean =>
    (label === "amount" || label === "date") &&
    options.label?.includes(label) !== true
  const exact = found.filter((each) => !unasked(each))
  const named = hidden.has("people")
    ? both((form) => namePlaces(options.names ?? [], form))
    : []
  return {
    folded,
    /** Where the names on the item stand, or a part of one. */
    named,
    guesses: [
      ...both((form) => guessesIn(form, options)),
      ...named.map((place) => ({ ...place, kind: "people" as const })),
      ...found.filter(unasked).map(({ label, start, end }) => ({
        kind: LABEL_KIND[label],
        start,
        end,
      })),
    ],
    secrets: both((form) => findSecrets(form, under, names, given)),
    /** What has a label, whole; `more` is joined with what it overlaps. */
    exact: (more: readonly Found[] = []) =>
      joined([...exact, ...more]).filter(
        (one) =>
          one.end > one.start &&
          !(LABEL_KIND[one.label] === "numbers" && inAmount(one))
      ),
  }
}

/** Where a detail stands in the text as given. Places can overlap. */
export type PrivatePlace = { kind: HiddenKind; from: number; to: number }

/**
 * Every detail of the kinds asked for, with its place in the text as given. No part of a password
 * is given as anything else.
 */
export function privatePlaces(
  raw: string,
  options: MaskOptions
): PrivatePlace[] {
  const { folded, guesses, exact, ...all } = findAll(raw, options)
  const secrets = asOne(all.secrets)
  const inSecret = within(folded.text.length, secrets)
  const places = new Map<string, PrivatePlace>()
  for (const { kind, ...span } of [
    ...secrets.map((each) => ({ ...each, kind: "secret" as const })),
    ...guesses,
    ...exact().map((each) => ({ ...each, kind: LABEL_KIND[each.label] })),
  ]) {
    if (span.end <= span.start || (kind !== "secret" && inSecret(span)))
      continue
    const { start: from, end: to } = folded.unfold(span)
    places.set(`${kind} ${String(from)} ${String(to)}`, { kind, from, to })
  }
  return [...places.values()]
}

/** A stretch of a text that a reader does not get. `value` stays on the Mac. */
export type PrivateStretch = {
  at: number
  kind: HiddenKind
  value: string
  /**
   * What it is, where the finder can tell and has the whole of it, so a stand-in can take its place.
   * Left out of a broader guess, such as a capitalised word that may be a name.
   */
  label?: PrivateLabel
  /** Where it stands in the text as given, when folding changed that text. */
  given?: { at: number; value: string }
}

/** The labels of what can say who somebody is. */
const WHO_LABELS: readonly PrivateLabel[] = ["name", "email", "phone"]

const PIECES = /\p{L}+|\p{N}+/gu
const piecesOf = (text: string): string[] => text.match(PIECES) ?? []
const hasDigit = (text: string): boolean => /\p{Nd}/u.test(text)
/** As it is compared. In lower case this one letter is two, and every place after it would move. */
const compared = (text: string): string =>
  foldCase(latinLetters(text).replaceAll("\u0130", "I"))

/**
 * What is left of a password where a name in it stands for itself: the "!2024" of "Seabreeze!2024".
 * It goes by these pieces alone and never by the name between them. Whoever calls a word with a
 * guessed name a password then gets the same as with the right one.
 */
function besideNames(
  given: string,
  who: Uint8Array,
  { item = [], given: told = [], under }: MaskOptions
): Span[] {
  const text = compared(given)
  const words = [...given.matchAll(/\S+/gu)].flatMap(({ 0: word, index }) => {
    const ofWho = who.subarray(index, index + word.length)
    if (!ofWho.includes(1) || !ofWho.includes(0)) return []
    const pieces = placesOf(text.slice(index, index + word.length), PIECES)
      .map(({ start, end }) => ({ start: start + index, end: end + index }))
      .filter(({ start, end }) => !who.subarray(start, end).includes(1))
    return pieces.some(({ start, end }) => hasDigit(text.slice(start, end)))
      ? [{ start: index, end: index + word.length, pieces }]
      : []
  })
  if (words.length === 0) return []
  const own = under === undefined ? { text: given } : { text: given, under }
  const known = new Set(
    [...told, ...secretsOf(item), ...secretsOf([own])]
      .map((value) => compared(foldText(value)))
      .filter(hasDigit)
      .flatMap(piecesOf)
  )
  return words.flatMap(({ start, end, pieces }) => {
    const held = pieces.filter((each) =>
      known.has(text.slice(each.start, each.end))
    )
    if (!held.some((each) => hasDigit(text.slice(each.start, each.end))))
      return []
    // With the signs that join it to the name or to the next piece.
    const isSign = (i: number): boolean =>
      i >= start &&
      i < end &&
      who[i] === 0 &&
      !/[\p{L}\p{N}]/u.test(text.charAt(i))
    return held.map((each) => {
      let [from, to] = [each.start, each.end]
      while (isSign(from - 1)) from--
      while (isSign(to)) to++
      // What ends a sentence is no part of it.
      if (to === end)
        while (to > each.end && /[.,;:?)"'\]]/u.test(text.charAt(to - 1))) to--
      return { start: from, end: to }
    })
  })
}

/**
 * Finds what is hidden in a text: the one finder in eido (ADR 0023). Whether a stretch is dropped,
 * or swapped for a stand-in that can be turned back, is up to who asked. `text` is what the
 * stretches are counted in: the text with look-alike and invisible characters folded.
 */
export function findPrivate(
  raw: string,
  options: MaskOptions
): { text: string; stretches: PrivateStretch[] } {
  const { folded, stretches } = stretchesIn(raw, options)
  return { text: folded.text, stretches }
}

function stretchesIn(raw: string, options: MaskOptions) {
  const all = findAll(raw, options)
  const { folded, guesses, exact } = all
  const { text } = folded
  // Where something says who somebody is.
  const who = new Uint8Array(text.length)
  if (options.secretsFirst !== true && options.hide.includes("people"))
    for (const { start, end } of [
      ...all.named,
      ...exact().filter(({ label }) => WHO_LABELS.includes(label)),
    ])
      who.fill(1, start, end)
  const isWho = ({ again, start, end }: Secret): boolean =>
    again === true && who.subarray(start, end).includes(1)
  const secrets = all.secrets.filter((each) => !isWho(each))
  // For each character, the rank of the first kind that covers it.
  const cover = new Uint8Array(text.length).fill(FIRST.length)
  const mark = ({ start, end }: Span, rank: number) => {
    for (let i = start; i < end; i++)
      if (rank < (cover[i] ?? 0)) cover[i] = rank
  }
  for (const each of secrets) mark(each, FIRST.indexOf("secret"))
  for (const each of guesses) mark(each, FIRST.indexOf(each.kind))
  // Secrets are labelled only where nothing else in them has a finer label: their length is 0.
  const whole = exact(
    secrets.map((each) => ({ ...each, label: "code", longest: 0 }))
  )
  // One of these is one stretch, of the first of the kinds that cover any of it.
  const labels = new Uint32Array(text.length)
  whole.forEach((each, index) => {
    mark(each, FIRST.indexOf(LABEL_KIND[each.label]))
    mark(
      each,
      cover.subarray(each.start, each.end).reduce((a, b) => Math.min(a, b))
    )
    labels.fill(index + 1, each.start, each.end)
  })
  // A password that was left to the name it is, for where that name shows.
  const asWho = new Uint8Array(text.length)
  for (const each of all.secrets.filter(isWho))
    asWho.fill(1, each.start, each.end)
  const people = FIRST.indexOf("people")
  for (const each of besideNames(text, who, options))
    mark(each, FIRST.indexOf("secret"))
  const guessed = (i: number) =>
    cover[i] === people && labels[i] === 0 && /\s/u.test(text.charAt(i))
  const planted = plantedIn(text, options.letters)
  const shows = new Uint8Array(text.length)
  for (const { start, end } of placesOfNames(text, options.shown ?? []))
    // Whoever may be named could still call themselves what a stand-in is.
    if (!planted.some((one) => one.start < end && start < one.end)) {
      shows.fill(1, start, end)
      for (let i = start; i < end; i++)
        if (cover[i] === people) {
          cover[i] = asWho[i] === 1 ? FIRST.indexOf("secret") : FIRST.length
          labels[i] = 0
        }
      // The spaces around it stay with it: "Thanks Dana".
      for (let i = start - 1; guessed(i); i--) cover[i] = FIRST.length
      for (let i = end; guessed(i); i++) cover[i] = FIRST.length
    }
  // A name that shows explains nothing: a password with no other name in it is hidden whole.
  for (const each of all.secrets.filter(isWho)) {
    const { start, end } = each
    if (who.subarray(start, end).every((is, i) => is === 0 || shows[start + i]))
      for (let i = start; i < end; i++) {
        cover[i] = FIRST.indexOf("secret")
        labels[i] = 0
      }
  }

  const stretches: PrivateStretch[] = []
  for (let i = 0; i < text.length;) {
    const kind = FIRST[cover[i] ?? FIRST.length]
    let end = i + 1
    while (
      end < text.length &&
      cover[end] === cover[i] &&
      labels[end] === labels[i]
    )
      end++
    if (kind !== undefined) {
      const label = whole[(labels[i] ?? 0) - 1]?.label
      const given = folded.unfold({ start: i, end })
      stretches.push({
        at: i,
        kind,
        value: text.slice(i, end),
        ...(label === undefined ? {} : { label }),
        ...(text === raw
          ? {}
          : {
              given: {
                at: given.start,
                value: raw.slice(given.start, given.end),
              },
            }),
      })
    }
    i = end
  }
  return { folded, stretches }
}

/** What stands for the person a hidden stretch names, by their name, address or number. */
function standsFor(
  { kind, label, value }: PrivateStretch,
  { standFor }: MaskOptions
): string | undefined {
  if (kind === "secret" || kind === "sensitive") return undefined
  if (label === "name" || label === "phone") return standFor?.(value)
  // An address is found with the full stop after it, and at times with the next word.
  const [address, other] =
    label === "email" ? (value.match(/[^\s<>]+@[^\s<>]+/gu) ?? []) : []
  return address === undefined || other !== undefined
    ? undefined
    : standFor?.(address.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
}

/** What may stand between two parts of one name: "Dana M. Whitlock". */
const IN_A_NAME = /^[ ,._-]{1,3}(?:\p{Lu}[ ,._-]{1,3})?$/u

/** Splits a text into what a reader gets and what is hidden from it. */
export function maskText(raw: string, options: MaskOptions): AccessSegment[] {
  const { text, stretches } = findPrivate(raw, options)
  return segmentsOf(text, stretches, { start: 0, end: text.length }, options)
}

/**
 * The same for parts of one text, each read with all that stands around it: the password in one
 * message is told by the word in the message before.
 */
export function maskParts(
  raw: string,
  parts: readonly { start: number; end: number }[],
  options: MaskOptions
): AccessSegment[][] {
  const { folded, stretches } = stretchesIn(raw, options)
  return parts.map((part) =>
    part.end > part.start
      ? segmentsOf(folded.text, stretches, folded.fold(part), options)
      : []
  )
}

function segmentsOf(
  text: string,
  stretches: readonly PrivateStretch[],
  { start, end }: Span,
  options: MaskOptions
): AccessSegment[] {
  const out: AccessSegment[] = []
  let at = start
  // The last one that something stands for: how many pieces there were with it, and its end.
  let named: { as: string; pieces: number; end: number } | undefined
  /** The spaces at the end of the hidden stretch before, which stay beside a stand-in. */
  let spaces = ""
  for (const stretch of stretches) {
    const stop = stretch.at + stretch.value.length
    if (stop <= start) continue
    if (stretch.at >= end) break
    const as = standsFor(stretch, options)
    if (
      as !== undefined &&
      named?.as === as &&
      (stretch.at === named.end ||
        IN_A_NAME.test(text.slice(named.end, stretch.at)))
    ) {
      // Another part of the same person's name: they stand there once.
      out.length = named.pieces
      at = named.end = stop
      spaces = ""
      continue
    }
    if (stretch.at > at) out.push({ text: text.slice(at, stretch.at) })
    else if (as !== undefined && spaces !== "") out.push({ text: spaces })
    spaces = ""
    at = stop
    const last = out.at(-1)
    const held = last !== undefined && "hidden" in last ? last : undefined
    if (as !== undefined) {
      out.push({ hidden: stretch.kind, as })
      named = { as, pieces: out.length, end: stop }
      continue
    }
    const { value, kind, label } = stretch
    if (
      options.standIn !== undefined &&
      label !== undefined &&
      kind !== "secret" &&
      kind !== "sensitive"
    ) {
      out.push({ text: options.standIn(label, stretch.given?.value ?? value) })
      continue
    }
    if (held?.as !== undefined) {
      // "Dana's": the ending of a name that something stands for tells nothing.
      const [beside = ""] = /^(?:['\u2019]s(?=\s|$))?\s*/iu.exec(value) ?? []
      if (beside !== "") out.push({ text: beside })
      if (beside === value) continue
    }
    if (held?.hidden !== kind || held.as !== undefined)
      out.push({ hidden: kind })
    spaces = /\s*$/u.exec(value)?.[0] ?? ""
  }
  if (at < end) out.push({ text: text.slice(at, end) })
  return out
}

/**
 * The masked text as an outside reader gets it: every hidden stretch reads the same, but for a
 * person whom something stands for.
 */
export function maskedText(segments: readonly AccessSegment[]): string {
  return segments
    .map((segment) =>
      "text" in segment ? segment.text : (segment.as ?? HIDDEN)
    )
    .join("")
    .replace(/\[hidden\](?:[ ,]{0,2}\[hidden\])+/g, HIDDEN)
}
