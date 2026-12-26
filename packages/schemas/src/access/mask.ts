import type { AccessHide } from "../generated/types"
import {
  escapeRegex as escape,
  exactFinder,
  foldCase,
  joined,
  LABEL_KIND,
  mayHold,
  nameWords,
} from "./exact"
import type { Found, PrivateLabel } from "./exact"
import { HIDDEN, findSecrets, secretsOf } from "./mask-secrets"
import type { MaskedItem } from "./mask-secrets"
import {
  BARE_LINK,
  MONEY,
  MONTH,
  foldKeepingPlace,
  foldText,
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
export type AccessSegment = { text: string } | { hidden: HiddenKind }

/** What makes a text sensitive without asking a model. */
export type SensitiveWords = {
  /** The owner's words for sensitive subjects, by subject. */
  terms: Readonly<Record<string, readonly string[]>>
  /** The owner's own patterns for them. */
  flags: readonly string[]
}

export type MaskOptions = Pick<SensitiveWords, "terms"> & {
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
  /(?<![\d$\u20AC\u00A3\u00A5.,])\d(?:[ .-]?\d){7,}(?![\d,])/g,
  /(?<![\d$\u20AC\u00A3\u00A5.,])\d{5,}(?![\d,])/g,
  /\b(?=[A-Z0-9-]{0,40}\d)(?=[A-Z0-9-]{0,40}[A-Z])[A-Z0-9][A-Z0-9-]{4,40}\b/g,
  // The end of a card or account number, as a bank shows it: VISA *4471, ...4471, xx-4471.
  /(?:[*\u2022\u00B7]{1,20}|(?<!\.)\.{2,20}|(?<![\p{L}\p{N}])x{1,20})[ -]?\d{4,6}(?![\d*])/giu,
  /\b(?:visa|mastercard|amex|maestro)\s{1,3}\d{4}\b/giu,
]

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
        `${words.map(escape).join(between)}(?:['\\u2019]?s)?`
      )
    )
  return [...new Set(patterns)].flatMap((pattern) =>
    placesOf(text, new RegExp(pattern, "giu"))
  )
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
    all("amounts", [...AMOUNTS, ...PAYMENTS]),
    all("when", WHEN),
    all("people", PEOPLE),
    hidden.has("people")
      ? [...namePlaces(options.names ?? [], text), ...titleNames(text)].map(
          (place) => ({ ...place, kind: "people" as const })
        )
      : [],
  ].flat()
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
  return {
    folded,
    guesses: [
      ...both((form) => guessesIn(form, options)),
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
  const { folded, guesses, secrets, exact } = findAll(raw, options)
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
  const { folded, guesses, secrets, exact } = findAll(raw, options)
  const { text } = folded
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
  { standIn }: MaskOptions
): AccessSegment[] {
  const out: AccessSegment[] = []
  let at = start
  for (const stretch of stretches) {
    const stop = stretch.at + stretch.value.length
    if (stop <= start) continue
    if (stretch.at >= end) break
    if (stretch.at > at) out.push({ text: text.slice(at, stretch.at) })
    const last = out.at(-1)
    if (
      standIn !== undefined &&
      stretch.label !== undefined &&
      stretch.kind !== "secret" &&
      stretch.kind !== "sensitive"
    )
      out.push({
        text: standIn(stretch.label, stretch.given?.value ?? stretch.value),
      })
    else if (
      last === undefined ||
      !("hidden" in last) ||
      last.hidden !== stretch.kind
    )
      out.push({ hidden: stretch.kind })
    at = stop
  }
  if (at < end) out.push({ text: text.slice(at, end) })
  return out
}

/** The masked text as an outside reader gets it: every hidden stretch reads the same. */
export function maskedText(segments: readonly AccessSegment[]): string {
  return segments
    .map((segment) => ("text" in segment ? segment.text : HIDDEN))
    .join("")
    .replace(/\[hidden\](?:[ ,]{0,2}\[hidden\])+/g, HIDDEN)
}
