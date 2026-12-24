import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiTodayEvents,
  type CoreApiTodayEvents,
} from "@eido/schemas"

export type TodayEvent = CoreApiTodayEvents["events"][number]

export const TODAY_EVENTS_URL = "/api/core/today/events"

export type TodayEventsLoad =
  | { status: "ok"; data: CoreApiTodayEvents }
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
    return { status: "ok", data: parsed.value }
  } catch {
    return { status: "error" }
  }
}

/** All-day events first, then by start instant; events that tie keep core's order. */
export function orderEvents(events: readonly TodayEvent[]): TodayEvent[] {
  return [...events].sort((a, b) => {
    if (a.allDay !== b.allDay) return a.allDay ? -1 : 1
    return Date.parse(a.start) - Date.parse(b.start)
  })
}

/** "09:30" in `timeZone` on a 24-hour clock, whatever the browser's own zone or locale. */
function formatClock(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso))
}

/** "All day", "09:00–09:30", or just "09:00" for an event with no length. */
export function formatEventTime(event: TodayEvent, timeZone: string): string {
  if (event.allDay) return "All day"
  const start = formatClock(event.start, timeZone)
  if (Date.parse(event.end) <= Date.parse(event.start)) return start
  return `${start}–${formatClock(event.end, timeZone)}`
}

/** True once a timed event has ended; an all-day event stays current for its day. */
export function hasEnded(event: TodayEvent, now: Date): boolean {
  return !event.allDay && Date.parse(event.end) <= now.getTime()
}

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
      return "Apple Calendar isn't responding. Eido has paused reading it after repeated failures."
    case "not_synced":
      return "Eido hasn't read this day from Apple Calendar."
  }
}

/** "1 event today" or "3 events today". */
export function eventsSummary(count: number): string {
  return count === 1 ? "1 event today" : `${count} events today`
}
