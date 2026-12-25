import { addDays, localDateTime, localParts } from "../brief/local-time"

// The one place that turns moments into the owner's own day and clock for a prompt. A model is
// never handed a UTC time to convert: it would take the UTC date for the owner's, which is a day
// ahead all evening west of Greenwich and a day behind all morning east of it.

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

/** The owner's clock at one moment. */
export interface OwnersNow {
  /** YYYY-MM-DD, as a plan's dates are written. */
  date: string
  /** "Thursday" */
  weekday: string
  /** "8:30 PM" */
  time: string
  /** The IANA zone the clock is read in. */
  timezone: string
}

/** Words for a calendar date. UTC only reads the date back: no zone may move it. */
const dateWords = (date: string, options: Intl.DateTimeFormatOptions): string =>
  new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(
    new Date(`${date}T00:00:00Z`)
  )

/** "Thu, Dec 24, 2026" */
const dayText = (date: string): string =>
  dateWords(date, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  })

/** "8:30 PM", from minutes after midnight. */
function clockText(minutes: number): string {
  const hour = Math.floor(minutes / 60)
  return `${String(hour % 12 || 12)}:${String(minutes % 60).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`
}

export function ownersNow(now: Date, timezone: string): OwnersNow {
  const { date, minutes } = localParts(now, timezone)
  return {
    date,
    weekday: dateWords(date, { weekday: "long" }),
    time: clockText(minutes),
    timezone,
  }
}

/**
 * The owner's date, for a prompt whose answer holds dates. It leaves out the time, which would
 * change every minute, and the zone, which says where the owner is: a search plan may be written by
 * a model outside the Mac.
 */
export function todayLine(now: Date, timezone: string): string {
  const { weekday, date } = ownersNow(now, timezone)
  return `Today is ${weekday}, ${date}.`
}

/** The owner's date, time and zone, for a local prompt that has to place moments around now. */
export function nowLine(now: Date, timezone: string): string {
  const { date, weekday, time } = ownersNow(now, timezone)
  const day = dateWords(date, {
    month: "long",
    day: "numeric",
    year: "numeric",
  })
  return `It is now ${weekday}, ${day}, ${time} (${timezone}).`
}

/**
 * A stored moment as the owner's clock shows it: "Thu, Dec 24, 2026, 8:00 PM". A calendar date with
 * no time is only named. Anything else is returned as it is.
 */
export function shownTime(value: string, timezone: string): string {
  if (DATE_ONLY.test(value)) return dayText(value)
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return value
  const { date, minutes } = localParts(at, timezone)
  return `${dayText(date)}, ${clockText(minutes)}`
}

/** A stored event's start and end: moments, or for an all-day event midnights read as written. */
export interface EventTimes {
  start: string
  end: string
  allDay: boolean
}

/** The date an all-day bound is written with. Its offset is the Mac's, not a moment to convert. */
export const writtenDate = (bound: string): string => bound.slice(0, 10)

/** "EDT", or "GMT+5:30" for a zone without letters of its own in English. */
const zoneText = (at: Date, timezone: string): string =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    timeZoneName: "short",
  })
    .formatToParts(at)
    .find(({ type }) => type === "timeZoneName")?.value ?? ""

/**
 * When an event is, on the owner's clock: "Thu, Dec 24, 2026, 8:00 PM to 9:00 PM", with the second
 * date when it ends on another day, and the zone's letters when the clock changes in between. An
 * all-day event is its first and last day.
 */
export function shownSpan(event: EventTimes, timezone: string): string {
  if (event.allDay) {
    const first = writtenDate(event.start)
    const last = addDays(writtenDate(event.end), -1)
    return last > first
      ? `${dayText(first)} to ${dayText(last)}`
      : dayText(first)
  }
  const start = new Date(event.start)
  const end = new Date(event.end)
  const from = localParts(start, timezone)
  const to = localParts(end, timezone)
  const zones = [zoneText(start, timezone), zoneText(end, timezone)] as const
  const changed = zones[0] !== zones[1]
  const text = (minutes: number, zone: string): string =>
    changed ? `${clockText(minutes)} ${zone}` : clockText(minutes)
  const until = text(to.minutes, zones[1])
  return `${dayText(from.date)}, ${text(from.minutes, zones[0])} to ${
    to.date === from.date ? until : `${dayText(to.date)}, ${until}`
  }`
}

/**
 * An event's start and end as an intent carries them, for a model to copy: on the owner's clock with
 * that moment's offset. An all-day event's bounds stay as written, since their dates are what counts.
 */
export function copiedSpan(event: EventTimes, timezone: string): string {
  const bound = (value: string): string =>
    event.allDay ? value : localDateTime(new Date(value), timezone)
  return `${bound(event.start)} to ${bound(event.end)}`
}
