// Amounts of money, dates and times that can be told for what they are, with where they end (ADR
// 0023). They run as rules of `exactFinder`, beside the broader guesses in mask.ts, so the same rule
// for what reads anyone's mail holds here: no pattern backtracks without a bound.

type Figure<Label> = {
  label: Label
  pattern: RegExp
  /** Looks again at what the pattern found; a match it turns down stays readable. */
  accept?: (match: string) => boolean
}

const NUMERAL =
  "(?:\\d{1,3}(?:[,.'’ \\u00a0\\u202f]\\d{3}){1,5}(?!\\d)(?:[.,]\\d{1,2}(?!\\d))?|\\d{1,15}(?:[.,]\\d{1,2}(?!\\d))?)"
const MAGNITUDE = "(?:\\s?(?:k|mn?|bn|thousand|million|billion)\\b)?"
const CURRENCY_CODE =
  "(?:USD|EUR|GBP|CHF|CAD|AUD|NZD|JPY|CNY|INR|SEK|NOK|DKK|PLN|CZK|HUF|ZAR|SGD|HKD|KRW|MXN|BRL)"
const CURRENCY_WORD =
  "(?:dollars?|euros?|pounds?|cents?|pence|quid|bucks|francs?|yen|rupees?|pesos?|kron(?:or|er|a|e)|zł|kr)"

export const AMOUNT_RULES: readonly Figure<"amount">[] = [
  // The symbol or the code first: $1,200.00, € 45, US$5k, GBP 1.2m, Rs. 500.
  {
    label: "amount",
    pattern: new RegExp(
      `(?:(?<![\\p{L}\\p{N}_])(?:${CURRENCY_CODE}|Rs\\.?|kr\\.?)\\s?\\p{Sc}?|\\p{Sc})\\s?[-−]?${NUMERAL}${MAGNITUDE}(?:\\s?${CURRENCY_CODE}(?![\\p{L}\\p{N}_]))?`,
      "giu"
    ),
  },
  // The symbol, the code or the word last: 1.200,00 €, 45 EUR, 20 dollars, 2 million euros.
  {
    label: "amount",
    pattern: new RegExp(
      `(?<!\\d)${NUMERAL}${MAGNITUDE}\\s?(?:\\p{Sc}|(?:${CURRENCY_CODE}|${CURRENCY_WORD})(?![\\p{L}\\p{N}_]))`,
      "giu"
    ),
  },
  // No currency, but written as money: 1,200.00.
  {
    label: "amount",
    pattern: /(?<![\d.,])\d{1,3}(?:,\d{3}){1,5}\.\d{2}(?![\d,]|\.\d)/g,
  },
]

const DAY = "(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?"
const MONTH =
  "(?:(?:january|february|march|april|may|june|july|august|september|october|november|december)\\b|(?:jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\\b\\.?)"
const YEAR = "(?:(?:19|20)\\d{2}|['’]\\d{2})(?!\\d)"
const SPAN = "\\s?(?:[-–—&]|to|and)\\s?"
/** "Only 12 may attend" and "we march 5 miles" are no dates; with a capital, "th" or a year they are. */
const PLAIN_WORD = /^(?:\d{1,2}\s(?:may|march)|(?:may|march)\s\d{1,2})$/

export const DATE_RULES: readonly Figure<"date">[] = [
  // Weekdays; "Sat" and "Sun" only before a number, since they are also words.
  {
    label: "date",
    pattern: /\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\b/gi,
  },
  {
    label: "date",
    pattern:
      /\b(?:Mon|Tues?|Wed|Thu(?:rs?)?|Fri|(?:Sat|Sun)(?=\.?,?\s\d))\b(?!-)/g,
  },
  // 2027-08-02, with a time or without.
  {
    label: "date",
    pattern:
      /(?<![\d.])(?:19|20)\d{2}([-/.])(?:0?[1-9]|1[0-2])\1(?:0?[1-9]|[12]\d|3[01])(?:[T ][0-2]\d:[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?![\d:]|\.\d)/g,
  },
  // 02/08/2027 and 2.8.2027; with two digits for the year, points need two everywhere: 1.2.10 is
  // a version.
  {
    label: "date",
    pattern:
      /(?<![\w.])(?:(?:0?[1-9]|[12]\d|3[01])([-/.])(?:0?[1-9]|[12]\d|3[01])\1(?:19|20)\d{2}|(?:0?[1-9]|[12]\d|3[01])([-/])(?:0?[1-9]|[12]\d|3[01])\2\d{2}|(?:0[1-9]|[12]\d|3[01])\.(?:0[1-9]|1[0-2])\.\d{2})(?![\d/-]|\.\d)/g,
  },
  // 2 August 2027, the 2nd of August, 2-5 Aug.
  {
    label: "date",
    pattern: new RegExp(
      `(?<![\\w.])(?:${DAY}${SPAN})?${DAY}[\\s-](?:of\\s)?${MONTH}(?:,?[\\s-]${YEAR})?`,
      "gi"
    ),
    accept: (match) => !PLAIN_WORD.test(match),
  },
  // August 2, 2027, Aug 2nd, August 2-5, August 2027.
  {
    label: "date",
    pattern: new RegExp(
      `\\b${MONTH}\\s(?:${YEAR}|${DAY}(?![\\d:])(?:${SPAN}${DAY}(?![\\d:]))?(?:,?\\s${YEAR})?)`,
      "gi"
    ),
    accept: (match) => !PLAIN_WORD.test(match),
  },
  // Times: 14:30, 9:05 pm, 9 am, 9.30pm, 14h30.
  {
    label: "date",
    pattern:
      /(?<![\w:.])(?:(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\s?(?:[ap]m\b|[ap]\.m\b\.?))?(?![\d:])|(?:0?[1-9]|1[0-2])(?:\.[0-5]\d)?\s?(?:[ap]m\b|[ap]\.m\b\.?)|(?:[01]?\d|2[0-3])h[0-5]\d\b)/gi,
  },
]
