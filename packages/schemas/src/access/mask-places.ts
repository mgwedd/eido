import { MONTH } from "./mask-text"

// Postal addresses that can be told for what they are, with where they end (ADR 0023). They run as
// rules of `exactFinder`, on mail anyone can send, so the same rule holds here: every repeat is
// bounded, or starts only where its run starts.

type Place = {
  label: "address"
  pattern: RegExp
  /** Looks again at what the pattern found; a match it turns down stays readable. */
  accept?: (match: string, text: string, index: number) => boolean
  /** One street can end where the next one starts, or take a phone number for its house number. */
  overlapping?: true
}

const START = "(?<![\\p{L}\\p{N}])"
const END = "(?![\\p{L}\\p{N}])"
/** Between the words of an address: spaces, and the end of one line at most. */
const GAP = "(?:[^\\S\\n]{1,8}|[^\\S\\n]{0,8}\\n[^\\S\\n]{0,8})"
const NAME = "[\\p{L}'\\u2019-]"

/** What a number counts when it is no house number: "apartment 2 minutes away", "a 10 Minute Walk". */
const COUNTED =
  "(?:minutes?|mins?|hours?|hrs?|days?|nights?|weeks?|months?|quarters?|years?|yrs?|times?|miles?|mi|km|kms|kilomet(?:er|re)s?|met(?:er|re)s?|blocks?|floors?|doors?|stops?|percent|dollars?|euros?|pounds?|cents?|bucks|am|pm|a\\.m|p\\.m|uhr|jours?|d[i\u00ED]as?|giorni|dagen|tage?n?)"
const NOT_COUNTING = `(?!\\s?%|[.,:]\\d|${GAP}(?:${COUNTED}${END}|in a row))`

const eitherCase = (words: string) =>
  words.replace(
    /(?<!\p{L})\p{L}/gu,
    (letter) => `[${letter.toUpperCase()}${letter}]`
  )

const HOME_NUMBER = `(?:#|[Nn]o\\.?${GAP})?\\d{1,5}(?:[-/]?[A-Za-z])?${END}`
/** The home inside a building, before the street: Flat 2, 18 Fern Road. */
const HOME = `(?:(?:${eitherCase("flat|unit|suite|ste|apartment|apt")})\\.?${GAP}${HOME_NUMBER},?${GAP})?`
/** The home after the street: 18 Fern Road, apt 4. */
const HOME_AFTER = `(?:,?${GAP}(?:(?:${eitherCase("apt|apartment|unit|suite|ste")}|#)\\.?\\s{0,8}[\\p{L}\\d-]{1,8}|[Ff]lat${GAP}${HOME_NUMBER}))?`

const upper = (words: string) => `${words}|${words.toUpperCase()}`

/**
 * Words for a street that are everyday words as well, or that people write after a name of their
 * own: with a capital, after a name with one.
 */
const NAMED_STREET = upper(
  "Close|View|Hill|Row|Way|Walk|Rise|Trail|Loop|Route|Gardens|Grove|Crescent|Cres|Mews|Quay|Plaza|Alley|Heights|Parade|Esplanade|Wharf|Vale|Broadway"
)
/** A word of its name. A dot ends a short one only (St.), since it may end the sentence. */
const CAPITALISED = "\\p{Lu}(?:\\p{L}{0,2}\\.|[\\p{L}\\d'\\u2019-]{0,40})"

const LEADING_HOME = new RegExp(`^${HOME}(?=\\d)`, "iu")
/** "4 Months We Close", "a 10 Minute Walk", "2 PM. Close" and "on 14 June Rose Hill" name no house. */
const COUNTS = new RegExp(
  `^\\d{1,6}\\s{1,8}(?:(?:${COUNTED}|beds?|bedrooms?|seats?|people|I)${END}|(?:${MONTH})\\s{1,8}\\p{L}{1,40}\\s)`,
  "iu"
)
/** What is numbered itself: the top 10, step 3, iOS 17, page 4. */
const NUMBERED =
  /(?<![\p{L}\p{N}])(?:top|days?|weeks?|steps?|stages?|phases?|parts?|laps?|rounds?|chapters?|pages?|version|ios|ipados|macos|android|windows)\s{1,4}$/iu

const namesHouse = (match: string, text: string, index: number): boolean =>
  !COUNTS.test(match.replace(LEADING_HOME, "")) &&
  !NUMBERED.test(text.slice(Math.max(0, index - 16), index))

/** Words of a sentence, which are no part of a street's name written without capitals. */
const IN_A_SENTENCE =
  "(?:a|an|the|and|or|of|in|on|at|to|from|by|for|with|near|is|are|was|were|my|our|your|we|i|you|it)"

const ENGLISH: readonly Place[] = [
  // These say that it is a street in any case. With the letter after a house number.
  {
    label: "address",
    overlapping: true,
    pattern: new RegExp(
      `\\b${HOME}\\d{1,6}[A-Za-z]?\\s+(?:[\\p{Lu}\\d][\\p{L}\\d.'\\u2019-]*\\s+){1,4}(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|place|pl|highway|hwy|terrace|parkway|pkwy|circle|square|sq|(?<!\\b(?:each|either|one|both|any|no|this|that|the|every|same|half)\\s{1,8})way(?!\\s{1,8}(?:to|of|or|out|in|up|down|back|home|around)\\b))\\b\\.?${HOME_AFTER}`,
      "giu"
    ),
  },
  {
    label: "address",
    overlapping: true,
    pattern: new RegExp(
      `(?<![\\p{L}\\p{N}\\p{Sc}]|\\d[.,:])${HOME}\\d{1,6}(?:[A-Za-z]|[-/]\\d{1,5}[A-Za-z]?)?${GAP}(?:${CAPITALISED}${GAP}){1,4}(?:${NAMED_STREET})${END}${HOME_AFTER}`,
      "gu"
    ),
    accept: namesHouse,
  },
  {
    label: "address",
    overlapping: true,
    pattern: new RegExp(
      `(?<![\\p{L}\\p{N}\\p{Sc}]|\\d[.,:])${HOME}\\d{1,6}[a-z]?${GAP}(?:the${GAP}|(?:the${GAP})?(?:(?!${IN_A_SENTENCE}\\s)\\p{L}[\\p{L}'\\u2019-]{0,40}${GAP}){1,3})(?:grove|crescent|cres|mews|esplanade)${END}(?!${GAP}rolls?${END})${HOME_AFTER}`,
      "giu"
    ),
    accept: namesHouse,
  },
  // 18 Broadway, but not 2 Broadway tickets.
  {
    label: "address",
    pattern: new RegExp(
      `(?<![\\p{L}\\p{N}\\p{Sc}]|\\d[.,:])${HOME}\\d{1,6}[a-z]?${GAP}broadway${END}(?!${GAP}(?:shows?|tickets?|musicals?|plays?|hits?|songs?|stars?|seats?|productions?|performances?)${END})${HOME_AFTER}`,
      "giu"
    ),
  },
]

const HOMES: readonly Place[] = [
  {
    label: "address",
    pattern: new RegExp(
      `${START}(?:apartment|apt\\.?)${GAP}${HOME_NUMBER}${NOT_COUNTING}`,
      "giu"
    ),
  },
  // "Flat" and "suite" are ordinary words, so only after what an address starts with, or with a
  // letter after the number: sales stayed flat 3 months in a row.
  {
    label: "address",
    pattern: new RegExp(
      `${START}(?:(?<=(?:^|[\\n,(:;]|${START}(?:in|at|to))[^\\S\\n]{0,8})(?:flat|suite)${GAP}${HOME_NUMBER}|flat${GAP}(?![23]d)\\d{1,4}[a-f]${END})(?!${GAP}off${END})${NOT_COUNTING}`,
      "giu"
    ),
  },
  { label: "address", pattern: /\bP\.? ?O\.? Box \d{1,8}\b/giu },
]

/** A house number that comes last: 14, 14a, 14-16. */
const LAST_NUMBER = `\\d{1,5}(?:[-/]\\d{1,5})?(?:\\s?[a-z])?${END}(?![.:]\\d)`

const ELSEWHERE: readonly Place[] = [
  // German, Dutch and Swedish, in one word: Lindenstraße 14, Keizersgracht 5, Storgatan 3. A
  // "Sitzplatz 14" is a seat.
  {
    label: "address",
    pattern: new RegExp(
      `(?<![\\p{L}\\p{N}'\\u2019-])(?!(?:sitz|steh|park|stell|arbeits)platz)${NAME}{2,40}(?:stra(?:\u00DF|ss)e|str\\.|gasse|platz|allee|straat|gracht|laan|plein|v\u00E4gen|gatan)${GAP}${LAST_NUMBER}${NOT_COUNTING}`,
      "giu"
    ),
  },
  // In two words: Berliner Straße 14, Potsdamer Platz 4, Lange Straat 5.
  {
    label: "address",
    pattern: new RegExp(
      `(?<![\\p{L}\\p{N}'\\u2019-])(?:\\p{Lu}${NAME}{1,40}${GAP}(?:Stra(?:\u00DF|ss)e|Str\\.|Allee|Gasse|Straat|Gracht|Laan)|\\p{Lu}${NAME}{1,40}er${GAP}Platz)${GAP}${LAST_NUMBER}${NOT_COUNTING}`,
      "gu"
    ),
  },
  // French: 12 rue de la Gare, 3 bis avenue Victor Hugo.
  {
    label: "address",
    pattern: new RegExp(
      `${START}\\d{1,5}(?:[a-z]|\\s?(?:bis|ter))?,?${GAP}(?:(?:${eitherCase("rue|chemin|impasse|quai|all\u00E9e")})${GAP}(?:(?:de|du|des|la|le|les)${GAP}){0,3}|(?:${eitherCase("avenue|boulevard|place|route|cours")})${GAP}(?:de|du|des)${GAP}(?:(?:la|le|les)${GAP})?|(?:${eitherCase("avenue|boulevard")}|place)${GAP}(?=\\p{Lu}|d['\\u2019]))${NAME}{1,40}(?:[^\\S\\n]\\p{Lu}${NAME}{1,40}){0,3}`,
      "gu"
    ),
  },
  // Spanish, Italian and Portuguese: Calle Mayor 8, Via Roma, 12, Rua das Flores 5. "Via Email 3
  // times" is no street.
  {
    label: "address",
    pattern: new RegExp(
      `${START}(?:${eitherCase("calle|avenida|carrer|viale|piazza|corso|rua")}|Via(?!${GAP}(?:E-?mail|Zoom|Slack|Teams|Phone|Text|SMS|FaceTime|WhatsApp|Signal|Telegram|Skype|Google|Bus|Train|Flight)${END})|Plaza)(?:${GAP}(?:del?|della|dello|degli|delle|dei|di|da|das|dos|do|las?|los|el|(?:d|dell)['\\u2019]${NAME}{1,40}|\\p{Lu}[\\p{L}'\\u2019.-]{0,40})){1,5},?${GAP}(?:n[.o\\u00BA\\u00B0]{1,2}\\s?)?\\d{1,5}[a-z]?${END}${NOT_COUNTING}`,
      "gu"
    ),
  },
]

/** The letters a postcode starts with: the areas of the United Kingdom, which an order code rarely has. */
const UK_AREA =
  "A[BL]|B[ABDHLNRSTX]?|C[ABFHMORTVW]|D[ADEGHLNTY]|E[CHNX]?|F[KY]|G[LUY]?|H[ADGPRSUX]|I[GMPV]|JE|K[ATWY]|L[ADELNSU]?|M[EKL]?|N[EGNPRW]?|O[LX]|P[AEHLOR]|R[GHM]|S[AEGKLMNOPRSTWY]?|T[ADFNQRSW]|UB|W[ACDFNRSV]?|YO|ZE"
const POSTCODES: readonly Place[] = [
  {
    label: "address",
    pattern: new RegExp(
      `(?<![\\p{L}\\p{N}-])(?:${UK_AREA})\\d[A-Z\\d]?\\s{1,2}\\d[ABD-HJLNP-UW-Z]{2}(?![\\p{L}\\p{N}-])`,
      "gu"
    ),
  },
  // Canada.
  {
    label: "address",
    pattern:
      /(?<![\p{L}\p{N}-])[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z]\s{1,2}\d[ABCEGHJ-NPRSTV-Z]\d(?![\p{L}\p{N}-])/gu,
  },
]

export const ADDRESS_RULES: readonly Place[] = [
  ...ENGLISH,
  ...HOMES,
  ...ELSEWHERE,
  ...POSTCODES,
]
