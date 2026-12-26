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

const DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/

/** True for a real calendar date written YYYY-MM-DD ("2026-02-30" is not one). */
export function isCalendarDate(value: string): boolean {
  const match = DATE.exec(value)
  if (match === null) return false
  const [year, month, day] = [match[1], match[2], match[3]].map(Number)
  const parsed = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1))
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === (month ?? 1) - 1 &&
    parsed.getUTCDate() === day
  )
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

/** `date` moved by `days` calendar days. */
export function addDays(date: string, days: number): string {
  return new Date((dayNumber(date) + days) * DAY_MS).toISOString().slice(0, 10)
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
