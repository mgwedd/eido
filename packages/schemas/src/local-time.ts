export type LocalParts = { date: string; minutes: number }

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/

/** Minutes after local midnight for an `HH:MM` time. */
export function parseTime(time: string): number {
  const match = TIME.exec(time)
  if (match === null) throw new RangeError("time must be HH:MM")
  return Number(match[1]) * 60 + Number(match[2])
}

/** The calendar date (YYYY-MM-DD) and minutes after midnight of `now` in an IANA timezone. */
export function localParts(now: Date, timezone: string): LocalParts {
  if (!Number.isFinite(now.getTime()))
    throw new RangeError("now must be a valid date")
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now)
  } catch {
    throw new RangeError("timezone must be a valid IANA timezone")
  }
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((candidate) => candidate.type === type)?.value ?? ""
  return {
    date: `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`,
    minutes: Number(part("hour")) * 60 + Number(part("minute")),
  }
}

const DAY_MS = 86_400_000

function dayNumber(date: string): number {
  const [year, month, day] = date.split("-").map(Number)
  return Math.round(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1) / DAY_MS)
}

/** Whole calendar days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from)
}

/** Whether a text is a real calendar date written YYYY-MM-DD: "2026-02-30" is not one. */
export function isCalendarDate(text: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(text) &&
    new Date(`${text}T00:00:00Z`).toJSON()?.slice(0, 10) === text
  )
}

/** How many days the month of a date has. */
export function monthLength(date: string): number {
  return new Date(
    Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)), 0)
  ).getUTCDate()
}

/**
 * The next date after `date` that is this day of a month, or the last day of a month too short for
 * it: from January 28, day 2 is February 2 and day 30 is January 30.
 */
export function nextMonthDay(date: string, day: number): string {
  const inMonthOf = (month: string) =>
    `${month.slice(0, 8)}${String(Math.min(day, monthLength(month))).padStart(2, "0")}`
  const here = inMonthOf(date)
  return here > date
    ? here
    : inMonthOf(addDays(`${date.slice(0, 8)}01`, monthLength(date)))
}

/** Where a day begins last: what has come there has come everywhere. UTC-12, which POSIX writes so. */
export const LAST_ZONE = "Etc/GMT+12"

/** Where a day begins first: what has not come there has come nowhere. UTC+14. */
export const FIRST_ZONE = "Etc/GMT-14"

/** `date` moved by `days` calendar days. */
export function addDays(date: string, days: number): string {
  return new Date((dayNumber(date) + days) * DAY_MS).toISOString().slice(0, 10)
}

/** The first and the last date that a clock shows now anywhere on earth. */
export function datesOnEarth(now: Date): { earliest: string; latest: string } {
  const at = (timezone: string) => localParts(now, timezone).date
  return { earliest: at(LAST_ZONE), latest: at(FIRST_ZONE) }
}

/**
 * The first instant at which a clock in an IANA timezone shows `time` (`HH:MM`) on `date`. When the
 * clocks go forward over that time it is the first instant after the gap, whole days included, and
 * when they go back and show it twice it is the first of the two. It is for what happens at a time;
 * `momentAt` is for a time somebody wrote.
 */
export function localInstant(
  date: string,
  time: string,
  timezone: string
): Date {
  const wanted = dayNumber(date) * 1440 + parseTime(time)
  const shown = (minute: number): number => {
    const at = localParts(new Date(minute * 60_000), timezone)
    return dayNumber(at.date) * 1440 + at.minutes
  }
  // The offsets in force a day either side: every zone's change is one step between them.
  const offsets = [wanted - 1440, wanted + 1440].map(
    (minute) => shown(minute) - minute
  )
  const exact = offsets
    .map((offset) => wanted - offset)
    .filter((minute) => shown(minute) === wanted)
  if (exact.length > 0) return new Date(Math.min(...exact) * 60_000)
  // In the gap. The clock is behind the time before the change and past it after.
  let before = wanted - Math.max(...offsets)
  let after = wanted - Math.min(...offsets)
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2)
    if (shown(middle) < wanted) before = middle
    else after = middle
  }
  return new Date((shown(before) < wanted ? after : before) * 60_000)
}

const MINUTE_MS = 60_000
const DAY_MINUTES = 1440

/** How many minutes the clock in `timezone` is ahead of UTC at `at`. */
function offsetMinutes(at: Date, timezone: string): number {
  const { date, minutes } = localParts(at, timezone)
  return (
    dayNumber(date) * DAY_MINUTES +
    minutes -
    Math.floor(at.getTime() / MINUTE_MS)
  )
}

/**
 * The moment at which the clock in `timezone` shows `date` and `minutes` after midnight. A time that
 * comes twice, when the clock goes back, is the first of the two; one the clock skips, when it goes
 * forward, is as long after midnight as it says.
 */
export function momentAt(
  date: string,
  minutes: number,
  timezone: string
): Date {
  const asUtc = dayNumber(date) * DAY_MS + minutes * MINUTE_MS
  // The clock changes at most once around a day, so one of these two offsets is the right one.
  const [before = asUtc, after = asUtc] = [-DAY_MS, DAY_MS].map(
    (away) =>
      asUtc - offsetMinutes(new Date(asUtc + away), timezone) * MINUTE_MS
  )
  const shows = (at: number): boolean => {
    const local = localParts(new Date(at), timezone)
    return local.date === date && local.minutes === minutes
  }
  return new Date(shows(before) || !shows(after) ? before : after)
}

/** `at` as an RFC 3339 time on the clock of `timezone`, with that moment's own offset. */
export function localDateTime(at: Date, timezone: string): string {
  const offset = offsetMinutes(at, timezone)
  const shown = new Date(at.getTime() + offset * MINUTE_MS)
    .toISOString()
    .slice(0, 19)
  const size = Math.abs(offset)
  const two = (value: number): string => String(value).padStart(2, "0")
  return `${shown}${offset < 0 ? "-" : "+"}${two(Math.floor(size / 60))}:${two(size % 60)}`
}
