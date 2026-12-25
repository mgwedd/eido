// The ordinary ways of asking for money, or for something to be done by a date (#46). They decide
// which passages of a document the model reads and extract nothing themselves: a passage read for
// nothing costs one call to a local model, and one that is passed over is never read at all.

/** Where a sign is, `[start, end)`. A strong one asks; a weak one often only stands near an ask. */
export type Sign = { start: number; end: number; strong: boolean }

type Range = { start: number; end: number }

/**
 * Where a word can start or end. Cells of a stripped HTML table are joined with nothing between
 * them ("Amount due$84.20Due dateDec 27"), so that is also where a letter meets a digit after it,
 * and where a capital follows a small letter or a digit.
 */
const EDGE =
  "(?:(?<![\\p{L}\\p{N}_])|(?![\\p{L}\\p{N}_])|(?<=\\p{L})(?=\\p{N})|(?-i:(?<=[\\p{Ll}\\p{N}])(?=\\p{Lu})))"

/**
 * A pattern for whole words in which a space matches a run of whitespace. Every repeat has a
 * limit, so a scan takes time in proportion to the text, whatever the text holds.
 */
function wording(source: string): RegExp {
  return new RegExp(
    `${EDGE}(?:${source.replaceAll(" ", "\\s{1,40}")})${EDGE}`,
    "giu"
  )
}

const MONTH =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)"
const DAY = "(?:0?[1-9]|[12]\\d|3[01])"
/** December 27, 27 Dec 2026, 2026-12-27, 12/27/2026, 27.12.26, 12/27, 27/12 and 01/2027. */
const CALENDAR_DAY = [
  `${MONTH}\\.? ${DAY}(?:st|nd|rd|th)?`,
  `${DAY}(?:st|nd|rd|th)?(?: of)?(?: |-)${MONTH}`,
  "\\d{4}-\\d{1,2}-\\d{1,2}",
  "\\d{1,2}[/.-]\\d{1,2}[/.-](?:\\d{4}|\\d{2})",
  `(?:0?[1-9]|1[0-2])/(?:20\\d{2}|${DAY})`,
  `(?!24/7)${DAY}/(?:0?[1-9]|1[0-2])`,
].join("|")
/** A day said without its date, or a stretch of time that ends on one. */
const NAMED_DAY = [
  "(?:mon|tues|wednes|thurs|fri|satur|sun)day",
  "mon|tues?|wed|thu(?:rs?)?|fri",
  "today|tonight|tomorrow|noon|midnight|eod|close of business",
  "(?:the )?end of (?:the |this |next )?(?:day|week|month|year|term)",
  "(?:this|next) (?:week|month|year)",
  "the \\d{1,2}(?:st|nd|rd|th)",
  "\\d{1,3} (?:business |working |calendar )?(?:hours|days|weeks)",
].join("|")
const CURRENCY = "(?:usd|eur|gbp|chf|cad|aud|nzd)"

/** What a wording may need beside it to count. */
const BESIDE = {
  money: wording(
    `(?:[$£€¥]|${CURRENCY})\\s?(?!0[.,]00)\\d[\\d.,]{0,15}|\\d[\\d.,]{0,15}\\s?(?:[£€]|${CURRENCY}|dollars|euros|pounds)`
  ),
  calendarDay: wording(CALENDAR_DAY),
  day: wording(`${CALENDAR_DAY}|${NAMED_DAY}`),
  /** A day by which something has to happen, with or without a time: "by 5 pm on Friday". */
  deadline: wording(
    `(?:by|before|until|within|no later than|not later than)(?: \\d{1,2}(?::\\d{2})?(?:\\s?[ap]\\.?m\\.?)?,?)?(?: (?:on|the|this|next|coming)){0,2} (?:${CALENDAR_DAY}|${NAMED_DAY}|${MONTH})`
  ),
} as const

type Beside = keyof typeof BESIDE

type Wording = {
  strong: boolean
  find: RegExp
  /** Counts only with one of these within so many characters; the sign then covers both. */
  beside?: { any: readonly Beside[]; within: number }
  /** What makes it no ask after all. */
  unless?: (text: string, sign: Range) => boolean
}

const wholeWords = (source: string): RegExp =>
  new RegExp(`(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`, "iu")

const around = (text: string, { start, end }: Range, reach: number): string =>
  text.slice(Math.max(0, start - reach), end + reach)

const NOTHING_BEFORE =
  /(?<![\p{L}\p{N}_])(?:no|nothing)(?:\s+\p{L}+){0,3}\s*$/iu
const ZERO_AFTER = /^[^\p{L}\p{N}]{0,8}0(?:[.,]00?)?(?![\d.,]*\d)/u
/** "No payment is due", "nothing more is due", "Amount due: $0.00". */
const nothingOwed = (text: string, { start, end }: Range): boolean =>
  NOTHING_BEFORE.test(text.slice(Math.max(0, start - 40), start)) ||
  ZERO_AFTER.test(text.slice(end, end + 16))

const SALE = wholeWords(
  "sale|\\d{1,2}% off|deals?|discounts?|coupons?|promo|gift cards?|shop now|free shipping"
)
const PAID = wholeWords(
  "receipt|refund|refunded|you (?:paid|sent)|was (?:made|issued)|(?:was|been) paid|paid (?:on|with|in full)|payment received|received your payment|thank you for (?:your|the) (?:payment|order|purchase)|your order|order (?:number|total|summary|confirmed|confirmation)"
)
const forSale = (text: string, sign: Range): boolean =>
  SALE.test(around(text, sign, 200))
/** A price beside a day is also how a sale, or something already paid, is written. */
const paidOrForSale = (text: string, sign: Range): boolean =>
  forSale(text, sign) || PAID.test(around(text, sign, 200))

/** What money is asked for as. */
const CHARGE =
  "(?:amounts?|payments?|balance|minimum|total|rent|fees?|dues|tax(?:es)?|premiums?|invoices?|instal?lments?|bill|fine|tuition|deposit|charges)"
/** What someone can be asked to do by a day. */
const ACT = [
  "pay|payable|remit|settle|sign|return|reply|respond|submit|file|complete|register|rsvp|confirm|provide|upload|renew|apply|enroll?|appeal|contest|cancel|opt out",
  "fill (?:in|out)|(?:turn|hand|send|handed|turned) in|send (?:me|us|it|them|the|your|back|over)|let (?:me|us) know|get back to",
  "be (?:paid|remitted|settled|signed|returned|submitted|filed|completed|received|renewed|postmarked)|needed|required",
].join("|")

const WORDINGS: readonly Wording[] = [
  {
    strong: true,
    find: wording(
      `${CHARGE} (?:(?:is|are|now|past) ){0,3}due|due (?:by|on|before|upon|immediately|now|in full|date)|past[\\s-]due|overdue|arrears|delinquent`
    ),
    unless: nothingOwed,
  },
  {
    strong: true,
    find: wording("due(?! (?:to|course|diligence|process))"),
    beside: { any: ["money", "day"], within: 60 },
    unless: nothingOwed,
  },
  {
    strong: true,
    find: wording(
      "you (?:still |now |currently |may )?owe|(?:amount|balance|still) (?:is )?(?:owed|owing)|unpaid|(?:not|never) (?:yet )?(?:been )?paid|outstanding (?:balance|amount|invoices?|payments?|bills?|charges?)|(?:balance|amount|payment|invoice) (?:is |remains )?outstanding|patient responsibility|negative balance"
    ),
    unless: nothingOwed,
  },
  {
    strong: true,
    find: wording(
      "late (?:fees?|charges?|penalt(?:y|ies))|final (?:notice|reminder|demand)|payment (?:is )?(?:required|requested|reminder|request|late|failed|declined|unsuccessful)|payment (?:was|has been) (?:declined|returned|rejected)|(?:not|unable to|couldn.t) (?:process|collect|take) your payment"
    ),
    unless: nothingOwed,
  },
  {
    strong: true,
    find: wording(
      "(?:please|kindly) (?:pay|remit|settle|transfer)|pay (?:now|online|immediately|your (?:bill|invoice|balance|rent|fees?|share|premium|fine|tax(?:es)?))|payable"
    ),
  },
  {
    strong: true,
    find: wording("ow(?:e|es|ed)|pay|remit|settle"),
    beside: { any: ["money"], within: 80 },
    unless: forSale,
  },
  {
    strong: true,
    find: wording("invoice|statement|bill|citation|violation"),
    beside: { any: ["money"], within: 200 },
    unless: paidOrForSale,
  },
  {
    strong: true,
    find: wording(
      "will be (?:automatically )?(?:charged|debited|billed|withdrawn|deducted|collected|taken)"
    ),
    beside: { any: ["money", "day"], within: 120 },
  },
  {
    strong: true,
    find: wording(ACT),
    beside: { any: ["deadline"], within: 120 },
  },
  {
    strong: true,
    find: wording(
      "you (?:only )?have (?:until|\\d{1,3} (?:business |working |calendar )?days)|last day (?:to|for)"
    ),
    unless: forSale,
  },
  {
    strong: true,
    find: wording(
      "renew(?!ed)\\p{L}{0,8}|terminat\\p{L}{0,8}|lapses?|trial (?:period )?(?:ends?|is ending)|must (?:appear|attend|report)"
    ),
    beside: { any: ["day"], within: 80 },
  },
  {
    strong: true,
    find: wording(
      "expir(?:e|es|ing|y|ation)|deadline|(?:registration|enroll?ment|applications?) (?:period )?(?:closes?|ends?)"
    ),
    beside: { any: ["day"], within: 80 },
    unless: forSale,
  },
  {
    strong: false,
    find: wording("renew\\p{L}{0,8}|terminat\\p{L}{0,8}|invoices?"),
  },
  {
    strong: false,
    find: wording(
      "(?:action|response|signature) (?:is )?(?:required|needed|requested)"
    ),
    unless: nothingOwed,
  },
  {
    strong: false,
    find: wording(
      "(?<!(?:privacy|cookie|legal|copyright|you|you.ll|may|might|will) )notices?"
    ),
  },
  { strong: false, find: BESIDE.deadline, unless: paidOrForSale },
  {
    strong: false,
    find: BESIDE.money,
    beside: { any: ["calendarDay"], within: 80 },
    unless: paidOrForSale,
  },
]

const find = (text: string, pattern: RegExp): Range[] =>
  Array.from(text.matchAll(pattern), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }))

type Cursor = { ranges: readonly Range[]; next: number }

/**
 * The closest range within reach of `hit`, one behind it only when none follows. Hits come in
 * order, so each cursor only moves forward.
 */
function nearest(
  hit: Range,
  cursors: readonly Cursor[],
  within: number
): Range | undefined {
  let ahead: Range | undefined
  let behind: Range | undefined
  for (const cursor of cursors) {
    const { ranges } = cursor
    while ((ranges[cursor.next]?.end ?? Infinity) <= hit.start) cursor.next += 1
    const after = ranges[cursor.next]
    const before = ranges[cursor.next - 1]
    if (
      after !== undefined &&
      after.start - hit.end <= within &&
      after.start < (ahead?.start ?? Infinity)
    )
      ahead = after
    if (
      before !== undefined &&
      hit.start - before.end <= within &&
      before.end > (behind?.end ?? -1)
    )
      behind = before
  }
  return ahead ?? behind
}

/** Every sign in `text`, by where it starts. */
export function findSigns(text: string): Sign[] {
  const beside = new Map<Beside, Range[]>()
  const besides = (kind: Beside): Range[] => {
    const known = beside.get(kind) ?? find(text, BESIDE[kind])
    beside.set(kind, known)
    return known
  }
  const signs: Sign[] = []
  for (const { strong, find: pattern, beside: needs, unless } of WORDINGS) {
    const cursors = (needs?.any ?? []).map((kind): Cursor => ({
      ranges: besides(kind),
      next: 0,
    }))
    for (const hit of find(text, pattern)) {
      if (unless?.(text, hit) === true) continue
      if (needs === undefined) {
        signs.push({ ...hit, strong })
        continue
      }
      const closest = nearest(hit, cursors, needs.within)
      if (closest === undefined) continue
      signs.push({
        start: Math.min(hit.start, closest.start),
        end: Math.max(hit.end, closest.end),
        strong,
      })
    }
  }
  return signs.sort((a, b) => a.start - b.start || b.end - a.end)
}
