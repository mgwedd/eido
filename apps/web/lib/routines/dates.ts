import {
  dateInWords,
  daysBetween,
  localParts,
  timeInWords,
} from "@eido/schemas"

// Dates and times around a routine, always in the owner's time zone, which core says.

export const deviceTimezone = (): string =>
  new Intl.DateTimeFormat().resolvedOptions().timeZone

function clock(at: Date, timezone: string): string {
  const { minutes } = localParts(at, timezone)
  return timeInWords(
    [Math.floor(minutes / 60), minutes % 60]
      .map((part) => String(part).padStart(2, "0"))
      .join(":")
  )
}

/** Beyond this a date without its year could be read as this year's. */
const ANOTHER_YEAR_DAYS = 300

/** "Jan 1", or with its year when that is not plain. */
export function shortDate(date: string, today: string): string {
  const far = Math.abs(daysBetween(today, date)) > ANOTHER_YEAR_DAYS
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    ...(far ? { year: "numeric" } : {}),
  }).format(new Date(`${date}T00:00:00Z`))
}

/** "Today, 4:00 PM", "Tomorrow", "Jan 1". */
export function nextInWords(at: Date, timezone: string, now: Date): string {
  const today = localParts(now, timezone).date
  const { date } = localParts(at, timezone)
  const days = daysBetween(today, date)
  if (days === 0) return `Today, ${clock(at, timezone)}`
  return days === 1 ? "Tomorrow" : shortDate(date, today)
}

/** "January 1, 2027 at 9:00 AM". */
export const momentInWords = (at: Date, timezone: string): string =>
  `${dateInWords(localParts(at, timezone).date)} at ${clock(at, timezone)}`
