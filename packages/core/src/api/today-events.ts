import type { DatabaseSync } from "node:sqlite"
import type { CoreApiTodayEvents, GateConnectorHealth } from "@eido/schemas"
import { addDays, isCalendarDate } from "../brief/local-time"
import {
  APPLE_CALENDAR_CONNECTOR,
  appleCalendarCovers,
} from "../connectors/apple-calendar/sync"
import { isIanaTimezone } from "../profile/validate"
import { dayOf, localDay } from "../triage/day"

/**
 * GET /today/events (#833): today's Apple Calendar events, or those of `?day=YYYY-MM-DD`, in the
 * owner's zone or, with `day`, the one `?timezone=` names.
 */
export const TODAY_EVENTS_PATH = "/today/events"

/** The gate's `lastError` for a connector it disabled after the platform refused access. */
const ACCESS_REFUSED = "auth_failed"

/** A day lists at most this many events (the schema's `maxItems`). */
export const MAX_TODAY_EVENTS = 200
/** A title is cut at this many characters (the schema's `maxLength`). */
export const MAX_TODAY_EVENT_TITLE_CHARS = 200
/** `day` may be at most this many days before or after today. */
export const MAX_DAYS_FROM_TODAY = 366

// Live event heads only: syncing a calendar that was retired, excluded or disabled removes its
// heads (`retireCalendar`), so its events are not here. Past versions of an edited event have no
// head either. The event's day test runs in JavaScript: stored instants may carry an offset, so
// they do not compare as text.
const LIVE_APPLE_EVENTS = `SELECT f.event_id, f.start_at, f.end_at, f.all_day, t.title
  FROM document_heads h
  JOIN calendar_event_facts f ON f.sha256 = h.sha256 AND f.source = h.source
  JOIN document_text t ON t.sha256 = h.sha256
  WHERE f.source = ?`

interface Row {
  id: string
  title: string
  start: string
  end: string
  allDay: boolean
  startMs: number
  endMs: number
}

function readRow(row: Record<string, unknown>): Row | null {
  const start = String(row["start_at"])
  const end = String(row["end_at"])
  const startMs = Date.parse(start)
  const endMs = Date.parse(end)
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return null
  return {
    id: String(row["event_id"]),
    title: (typeof row["title"] === "string" ? row["title"] : "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_TODAY_EVENT_TITLE_CHARS),
    start,
    end,
    allDay: row["all_day"] === 1,
    startMs,
    endMs,
  }
}

/** Why Apple Calendar cannot be read right now (`unavailableCause` of the reply). */
export type AppleCalendarCause = Extract<
  CoreApiTodayEvents,
  { appleCalendarAvailable: false }
>["unavailableCause"]

/** The causes the connector's health gives; `not_synced` comes from the index instead. */
type HealthCause = Exclude<AppleCalendarCause, "not_synced">

/**
 * Why Today cannot treat Apple Calendar as reachable (#982, #1011), or null when it can. Core
 * knows this only from the gate's connector health for `apple-eventkit`. A refused read (calendar
 * access not granted to Eido Helper) makes the gate disable the connector with `auth_failed`:
 * `access_refused`. Any other degraded or open connector keeps its own health as the cause: the
 * Helper is not answering, with the connector still retrying (`degraded`) or its breaker open
 * (`open`). Without a health record (no pin yet, or no gate health to ask) core has no evidence
 * of a problem, so it returns null and the card shows its normal empty message. A healthy
 * connector whose owner session is gone is a different cause with its own copy, so it counts as
 * available.
 */
export function appleCalendarCause(
  connectors: GateConnectorHealth["connectors"]
): HealthCause | null {
  const apple = connectors.find((c) => c.name === APPLE_CALENDAR_CONNECTOR)
  if (apple === undefined || apple.health === "healthy") return null
  if (apple.lastError === ACCESS_REFUSED) return "access_refused"
  return apple.health
}

export type TodayEventsRouteResult =
  | { ok: true; body: CoreApiTodayEvents }
  | {
      ok: false
      code: "invalid"
      message: string
      fields: { field: string; message: string }[]
    }

/**
 * The zone a named day is read in: the one `timezone` in `params` names, or undefined for the
 * owner's. Read only beside a `day`.
 */
function requestedZone(
  params: URLSearchParams
): { zone: string | undefined } | { error: string } {
  const [zone, ...rest] = params.has("day") ? params.getAll("timezone") : []
  if (zone === undefined) return { zone: undefined }
  if (rest.length > 0 || zone.length > 64 || !isIanaTimezone(zone))
    return { error: "must be one IANA time zone" }
  return { zone }
}

/**
 * The day `params` asks for: null for none (today), or an error message for anything but one real
 * date within `MAX_DAYS_FROM_TODAY` of `today`.
 */
function requestedDay(
  params: URLSearchParams,
  today: string
): { day: string | null } | { error: string } {
  const [day, ...rest] = params.getAll("day")
  if (day === undefined) return { day: null }
  if (rest.length > 0 || !isCalendarDate(day))
    return { error: "must be one date, written YYYY-MM-DD" }
  // Dates of this shape compare as text.
  if (
    day < addDays(today, -MAX_DAYS_FROM_TODAY) ||
    day > addDays(today, MAX_DAYS_FROM_TODAY)
  )
    return { error: `must be within ${MAX_DAYS_FROM_TODAY} days of today` }
  return { day }
}

/** Whether an all-day event, whose end date is the day after its last, is on `date` as written. */
function isOnDate(event: Row, date: string): boolean {
  const first = event.start.slice(0, 10)
  return first <= date && (date < event.end.slice(0, 10) || date === first)
}

/**
 * The current Apple Calendar events that overlap one local day in the owner's zone: the day
 * containing `now`, or the one `day` in `params` names, read in the zone `timezone` in `params`
 * names when it does. In such a zone an all-day event counts by its dates as written, since its
 * instants are midnights on the owner's Mac. Earliest start first (all-day events share the day's
 * first instant, so ties go by uid). An event overlaps when it starts before the day ends and ends
 * after the day starts; an event with no length counts when it starts within the day. Titles are
 * cut at 200 characters and at most 200 events are listed. A connector `health` that is not null
 * makes the reply `appleCalendarAvailable: false` with that cause; the events core already indexed
 * are still listed. A named day the calendar sync has not read in full is unavailable too, as
 * `not_synced`: what is missing from it is unknown.
 */
export function todayEventsRoute(
  db: DatabaseSync,
  params: URLSearchParams,
  ownZone: string,
  now: Date,
  health: HealthCause | null
): TodayEventsRouteResult {
  const invalid = (field: string, message: string): TodayEventsRouteResult => ({
    ok: false,
    code: "invalid",
    message: "invalid input",
    fields: [{ field, message }],
  })
  const asking = requestedZone(params)
  if ("error" in asking) return invalid("timezone", asking.error)
  const timezone = asking.zone ?? ownZone
  const today = localDay(now, timezone)
  const asked = requestedDay(params, today.date)
  if ("error" in asked) return invalid("day", asked.error)
  const day = asked.day === null ? today : dayOf(asked.day, timezone)
  const dayStart = Date.parse(day.start)
  const dayEnd = Date.parse(day.end)
  const unavailable: AppleCalendarCause | null =
    health ??
    (asked.day === null || appleCalendarCovers(db, dayStart, dayEnd)
      ? null
      : "not_synced")
  const events = db
    .prepare(LIVE_APPLE_EVENTS)
    .all(APPLE_CALENDAR_CONNECTOR)
    .flatMap((row): Row[] => {
      const event = readRow(row)
      if (event === null) return []
      const overlaps =
        event.allDay && asking.zone !== undefined
          ? isOnDate(event, day.date)
          : event.startMs < dayEnd &&
            (event.endMs > dayStart || event.startMs >= dayStart)
      return overlaps ? [event] : []
    })
    .sort(
      (a, b) =>
        a.startMs - b.startMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    )
    .slice(0, MAX_TODAY_EVENTS)
    .map(({ id, title, start, end, allDay }) => ({
      id,
      title,
      start,
      end,
      allDay,
    }))
  return {
    ok: true,
    body:
      unavailable === null
        ? { timezone, date: day.date, appleCalendarAvailable: true, events }
        : {
            timezone,
            date: day.date,
            appleCalendarAvailable: false,
            unavailableCause: unavailable,
            events,
          },
  }
}
