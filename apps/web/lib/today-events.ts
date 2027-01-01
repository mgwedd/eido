import { describeKind, type PendingIntent } from "@/lib/today"
import { NO_TIMEZONE } from "@/lib/today-due-soon"
import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiTodayEvents,
  type CoreApiTodayEvents,
} from "@eido/schemas"

export type TodayEvent = CoreApiTodayEvents["events"][number]

/** An event of the day: in the calendar, or only proposed by the intent it names. */
export type DayEvent = TodayEvent & { intentId?: string }

export const TODAY_EVENTS_URL = "/api/core/today/events"

export type TodayEventsLoad =
  | { status: "ready"; data: CoreApiTodayEvents }
  | { status: "unauthenticated" }
  | { status: "error" }

/** True when the runtime knows `timeZone`; the schema only says it is a string. */
function knownTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone })
    return true
  } catch {
    return false
  }
}

/**
 * Reads the day's Apple Calendar events from core. The reply is parsed with its schema; a reply
 * that does not parse, or names a time zone this runtime does not know, is an error.
 */
export async function loadTodayEvents(
  signal: AbortSignal
): Promise<TodayEventsLoad> {
  try {
    const response = await tracedFetch(TODAY_EVENTS_URL, {
      cache: "no-store",
      signal,
    })
    if (response.status === 401) return { status: "unauthenticated" }
    if (!response.ok) return { status: "error" }
    const parsed = validateCoreApiTodayEvents(await response.json())
    if (!parsed.ok || !knownTimeZone(parsed.value.timezone))
      return { status: "error" }
    return { status: "ready", data: parsed.value }
  } catch {
    return { status: "error" }
  }
}

/** The owner's own day and time zone. Without a profile core counts in UTC; then this device's count. */
export function ownerClock(
  data: Pick<CoreApiTodayEvents, "timezone" | "date">,
  now: Date
): { timeZone: string; date: string } {
  if (data.timezone !== NO_TIMEZONE)
    return { timeZone: data.timezone, date: data.date }
  const { timeZone } = new Intl.DateTimeFormat().resolvedOptions()
  return { timeZone, date: dayIn(now, timeZone) }
}

/** The calendar date of a moment in `timeZone`, as YYYY-MM-DD. */
export function dayIn(at: Date | number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at)
}

/** "Thursday", for a date as core writes it. */
export function weekdayOf(date: string): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`))
}

/** "Thursday, December 24", for a date as core writes it. */
export function longDateOf(date: string): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`))
}

/** "9:41 AM" in `timeZone`. */
export function clockTime(at: Date | number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
  })
    .format(at)
    .replace(/\s/g, " ")
}

/** "9:41": on the line the order of the rows says which half of the day it is. */
export const bareTime = (at: number, timeZone: string): string =>
  clockTime(at, timeZone).replace(/ [AP]M$/, "")

/**
 * When an event is, on the owner's `date`: its start for a card, its start and end for the full
 * day, and both with AM and PM for a screen reader. One from the day before says until when it
 * runs, and one that ends on another day says which.
 */
export function eventTimes(
  event: { start: number; end: number },
  { timeZone, date }: { timeZone: string; date: string }
): { short: string; range: string; spoken: string } {
  const start = bareTime(event.start, timeZone)
  const end = bareTime(event.end, timeZone)
  const spokenEnd = clockTime(event.end, timeZone)
  if (dayIn(event.start, timeZone) < date)
    return {
      short: `until ${end}`,
      range: `until ${end}`,
      spoken: `until ${spokenEnd}`,
    }
  const spokenStart = clockTime(event.start, timeZone)
  if (event.end === event.start)
    return { short: start, range: start, spoken: spokenStart }
  const endDay = dayIn(event.end, timeZone)
  const on = endDay > date ? ` ${weekdayOf(endDay)}` : ""
  return {
    short: start,
    range: `${start}–${end}`,
    spoken: `${spokenStart} to ${spokenEnd}${on}`,
  }
}

/** Whether an event covers the whole of `date`: marked so, or begun before it and ending after it. */
function coversDay(
  event: DayEvent,
  { timeZone, date }: { timeZone: string; date: string }
): boolean {
  return (
    event.allDay ||
    (dayIn(Date.parse(event.start), timeZone) < date &&
      dayIn(Date.parse(event.end), timeZone) > date)
  )
}

/** The day's events: those that last all day, and those with a time of their own. */
export function splitEvents(
  events: readonly DayEvent[],
  clock: { timeZone: string; date: string }
): { allDay: DayEvent[]; timed: DayEvent[] } {
  return {
    allDay: events.filter((event) => coversDay(event, clock)),
    timed: events.filter((event) => !coversDay(event, clock)),
  }
}

/** The new events that wait for approval and would fall on `date`. */
export function proposedOn(
  intents: readonly PendingIntent[],
  { timeZone, date }: { timeZone: string; date: string }
): DayEvent[] {
  return intents.flatMap(({ id, kind, title, event }): DayEvent[] => {
    if (event === undefined) return []
    const { start, end, allDay } = event
    // An all-day event's bounds are dates as written, the last one not included.
    const from = allDay
      ? start.slice(0, 10)
      : dayIn(Date.parse(start), timeZone)
    const last = allDay
      ? dayIn(Date.parse(`${end.slice(0, 10)}T00:00:00Z`) - 1, "UTC")
      : dayIn(Math.max(Date.parse(start), Date.parse(end) - 1), timeZone)
    return from <= date && date <= (last < from ? from : last)
      ? [
          {
            id,
            intentId: id,
            title: title ?? describeKind(kind),
            start,
            end,
            allDay,
          },
        ]
      : []
  })
}

/** What an event is called. */
export const eventTitle = (title: string): string =>
  title === "" ? "Untitled event" : title

export type UnavailableCause = Extract<
  CoreApiTodayEvents,
  { appleCalendarAvailable: false }
>["unavailableCause"]

/**
 * The banner text for an unavailable Apple Calendar, by cause. Only refused access asks the owner
 * to change a permission (the design's copy). The others state what core knows, in plain words; the
 * design has no copy for them yet. Core gives `not_synced` only for a day a client asks for by date,
 * which the web does not do; the reply's type still carries it.
 */
export function unavailableMessage(cause: UnavailableCause): string {
  switch (cause) {
    case "access_refused":
      return "Apple Calendar isn't available. Allow calendar access in Eido Helper on the Mac."
    case "degraded":
      return "Apple Calendar isn't responding right now."
    case "open":
      return "Apple Calendar isn't responding. eido has paused reading it after repeated failures."
    case "not_synced":
      return "eido hasn't read this day from Apple Calendar."
  }
}

/** "1 event today" or "3 events today". */
export function eventsSummary(count: number): string {
  return count === 1 ? "1 event today" : `${count} events today`
}
