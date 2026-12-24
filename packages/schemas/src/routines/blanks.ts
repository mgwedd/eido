import { addDays, isCalendarDate, nextMonthDay } from "../local-time"

// The blanks an owner can leave in a routine's own words, such as {date} (ADR 0025). They are filled
// in only from the date of the run, and for a bill from its due date: never from what a mail or a
// file says, so nobody else can put words into what a routine sends.

const BLANK = /\{([^{}]*)\}/g
const PLUS = /^date\+([1-9]\d{0,2})$/
const NEXT = /^next (\d{1,2})$/

export type BlankFacts = {
  /** The local date the run is for, YYYY-MM-DD. */
  date: string
  /** For a bill, the date it is due. */
  due?: string
}

/** `2027-02-01` as "February 1, 2027": the same words whatever the machine's own language. */
export function dateInWords(date: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(new Date(`${date}T00:00:00Z`))
}

const monthInWords = (date: string): string =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    year: "numeric",
    month: "long",
  }).format(new Date(`${date}T00:00:00Z`))

/** What one blank stands for, or undefined when eido knows no such blank. */
function filled(name: string, { date, due }: BlankFacts): string | undefined {
  if (name === "date") return dateInWords(date)
  if (name === "month") return monthInWords(date)
  if (name === "next month") return monthInWords(nextMonthDay(date, 1))
  if (name === "due") return due === undefined ? undefined : dateInWords(due)
  const plus = PLUS.exec(name)?.[1]
  if (plus !== undefined) return dateInWords(addDays(date, Number(plus)))
  const next = Number(NEXT.exec(name)?.[1])
  return next >= 1 && next <= 31
    ? dateInWords(nextMonthDay(date, next))
    : undefined
}

/** Why a text cannot be filled in, or undefined when it can. */
export function blanksProblem(
  text: string,
  hasDue: boolean
): string | undefined {
  const facts = {
    date: "2027-01-01",
    ...(hasDue ? { due: "2027-01-01" } : {}),
  }
  for (const [whole, name = ""] of text.matchAll(BLANK))
    if (filled(name, facts) === undefined) return `eido can’t fill in ${whole}`
  return undefined
}

/** The text with every blank filled in. Throws for one `blanksProblem` would refuse. */
export function fillBlanks(text: string, facts: BlankFacts): string {
  if (!isCalendarDate(facts.date)) throw new RangeError("date is no date")
  return text.replace(BLANK, (whole, name: string) => {
    const value = filled(name, facts)
    if (value === undefined) throw new RangeError(`cannot fill in ${whole}`)
    return value
  })
}
