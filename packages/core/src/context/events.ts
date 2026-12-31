import type { DatabaseSync } from "node:sqlite"
import { localParts } from "../brief/local-time"
import {
  APPLE_CALENDAR_CONNECTOR,
  appleEventFlagsOf,
} from "../connectors/apple-calendar/sync"
import type { AppleEventFlags } from "../connectors/apple-calendar/sync"
import { fence, normalizeMaterial, toMaterial } from "../inference/fence"
import type { PromptPart } from "../inference/fence"
import { matchWords, stopWords } from "./match-words"
import { copiedSpan, shownSpan, writtenDate } from "./owners-time"

// The Events block of a proposal pack: the indexed calendar events that share a word with the
// owner's request, with their uids, so the model can name an existing event (#746). Titles come
// from the calendar, so they are untrusted: the block is fenced like any other material.

/** At most this many events are shown. */
export const MAX_EVENT_LINES = 10
/** A title is cut at this many characters. */
export const MAX_EVENT_TITLE_CHARS = 80
/** The longest uid a calendar intent carries (`eventUid`). */
const MAX_EVENT_UID_CHARS = 256
/** The longest calendar id `apple.event_update` carries (`calendarId`). */
const MAX_CALENDAR_ID_CHARS = 1024

export interface EventLine {
  uid: string
  /** The document it was read from. */
  documentId: string
  title: string
  start: string
  end: string
  allDay: boolean
  source: string
  /**
   * An Apple event only: whether it has attendees or belongs to a series, the two things that make
   * the Helper refuse `update_event` (#872). Absent for an event of another source.
   */
  appleFlags?: AppleEventFlags
  /** An Apple event only: the calendar it belongs to, which `apple.event_update` names (#785). */
  calendarId?: string
  /**
   * An Apple event only: whether `apple.event_update` may be offered for it. That needs the Helper
   * to accept the write (attendees and recurrence known and absent), the indexed location and notes
   * known so core can carry them, and the title, calendar id and uid reaching the model unchanged
   * so a copy of them is the stored value. When any of it is missing the event is read-only.
   */
  appleUpdate?: boolean
}

export interface MatchingEvents {
  /**
   * The shown events, upcoming or past (see `listMatchingEvents`): best match first, nearest to now
   * first on ties. At most `MAX_EVENT_LINES`.
   */
  events: EventLine[]
  /** How many events of the shown kind (upcoming or past) shared a word with the request. */
  matched: number
  /**
   * The two best matches are equally good: they share as many words with the request and cover
   * as large a share of their own title. The request does not say which one it means.
   */
  ambiguous: boolean
}

// The words of a request about a calendar event that every such request holds.
const STOP_WORDS = stopWords(
  "calendar calendars event events meeting meetings appointment appointments invite invites " +
    "invitation invitations today tomorrow " +
    "cancel cancelled canceled cancelling delete deleted remove removed move moved reschedule " +
    "rescheduled postpone postponed update updated rename renamed edit edited change changed " +
    "add create new set put"
)

// Words that make a request clearly about events already over.
const PAST_WORDS = new Set(
  "yesterday ago last past earlier previous previously".split(" ")
)

function words(text: string): Set<string> {
  return matchWords(text, STOP_WORDS)
}

/** Whether the request is about events already over ("yesterday", "last week", "two days ago"). */
function aboutThePast(request: string): boolean {
  const found = request.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  return found.some((w) => PAST_WORDS.has(w))
}

// Live event heads whose uid an intent can carry. Matching titles against the request stays in
// JavaScript: SQLite's lower() and LIKE fold ASCII only, so a word filter in SQL would miss
// titles in other scripts.
const LIVE_EVENTS = `SELECT h.sha256, f.event_id, f.source, f.calendar_id, f.start_at, f.end_at, f.all_day, f.has_attendees,
    f.recurring, f.details_known, f.modified_at, t.title
  FROM document_heads h
  JOIN calendar_event_facts f ON f.sha256 = h.sha256 AND f.source = h.source
  JOIN document_text t ON t.sha256 = h.sha256
  WHERE length(f.event_id) <= ${String(MAX_EVENT_UID_CHARS)}`

interface Scored {
  score: number
  coverage: number
  /** Start, as milliseconds. */
  start: number
  upcoming: boolean
  line: EventLine
}

/**
 * The current calendar events of the document index whose title shares a word with the request
 * (lowercase, stop words removed), at most ten, titles cut at 80 characters. Upcoming events (not
 * yet ended at `now`; an all-day event ends with its last day in `timezone`, the owner's) are listed,
 * soonest first on ties; past events instead, most recent first, only when the request is about the
 * past or no upcoming event matches. Best match first: most shared words, then the largest share of the title covered. A request that shares no word gets
 * none, and an event whose uid would not reach the model unchanged is never listed.
 */
export function listMatchingEvents(
  db: DatabaseSync,
  request: string,
  now: Date,
  timezone: string
): MatchingEvents {
  const wanted = words(request)
  const today = localParts(now, timezone).date
  const scored = db
    .prepare(LIVE_EVENTS)
    .all()
    .flatMap((row): Scored[] => {
      const uid = String(row["event_id"])
      if (normalizeMaterial(uid) !== uid) return []
      const title = typeof row["title"] === "string" ? row["title"] : ""
      const titleWords = words(title)
      const shared = [...titleWords].filter((w) => wanted.has(w)).length
      if (shared === 0) return []
      const start = String(row["start_at"])
      const end = String(row["end_at"])
      const allDay = row["all_day"] === 1
      const source = String(row["source"])
      const shown = title
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_EVENT_TITLE_CHARS)
      const isApple = source === APPLE_CALENDAR_CONNECTOR
      const calendarId = String(row["calendar_id"])
      const flags = appleEventFlagsOf({
        has_attendees: row["has_attendees"],
        recurring: row["recurring"],
      })
      return [
        {
          score: shared,
          coverage: shared / titleWords.size,
          start: Date.parse(start),
          upcoming: allDay
            ? writtenDate(end) > today
            : Date.parse(end) >= now.getTime(),
          line: {
            uid,
            documentId: String(row["sha256"]),
            title: shown,
            start,
            end,
            allDay,
            source,
            ...(isApple
              ? {
                  appleFlags: flags,
                  calendarId,
                  appleUpdate:
                    flags.known &&
                    !flags.hasAttendees &&
                    !flags.recurring &&
                    row["details_known"] === 1 &&
                    // The Helper refuses an update whose event changed since this time; without
                    // one the update could overwrite a later edit, so the event stays read-only.
                    typeof row["modified_at"] === "string" &&
                    row["modified_at"] !== "" &&
                    shown === title &&
                    normalizeMaterial(title) === title &&
                    normalizeMaterial(calendarId) === calendarId &&
                    calendarId.length <= MAX_CALENDAR_ID_CHARS,
                }
              : {}),
          },
        },
      ]
    })
  const upcoming = scored.filter((s) => s.upcoming)
  const past = scored.filter((s) => !s.upcoming)
  const preferPast =
    past.length > 0 && (upcoming.length === 0 || aboutThePast(request))
  const shown = preferPast ? past : upcoming
  // Nearest to now first: soonest upcoming, or most recent past.
  const direction = preferPast ? -1 : 1
  shown.sort(
    (a, b) =>
      b.score - a.score ||
      b.coverage - a.coverage ||
      direction * (a.start - b.start) ||
      (a.line.uid < b.line.uid ? -1 : 1)
  )
  const [first, second] = shown
  return {
    events: shown.slice(0, MAX_EVENT_LINES).map((s) => s.line),
    matched: shown.length,
    ambiguous:
      first !== undefined &&
      second !== undefined &&
      first.score === second.score &&
      first.coverage === second.coverage,
  }
}

/**
 * The Events block as prompt parts: a header, then one line per event, with its times on the owner's
 * clock as an intent carries them and in words, inside the pack's data fence. An Apple Calendar event
 * is marked read-only: `calendar.edit` and `calendar.delete` are Proton invitation operations and
 * refuse its uid. With `appleUpdate` set (the caller offers
 * `apple.event_update`), an Apple event that `appleUpdate` allows instead shows the calendar id the
 * intent names. No events render nothing.
 */
export function renderEventsBlock(
  list: Pick<MatchingEvents, "events" | "matched">,
  options: { timezone: string; appleUpdate?: boolean }
): PromptPart[] {
  if (list.events.length === 0) return []
  const apple = (e: EventLine): string => {
    if (e.source !== APPLE_CALENDAR_CONNECTOR) return ""
    return options.appleUpdate === true &&
      e.appleUpdate === true &&
      e.calendarId !== undefined
      ? ` | calendarId=${e.calendarId}`
      : " | read-only"
  }
  const lines = list.events.map(
    (e) =>
      `- uid=${e.uid} | ${e.title} | ${copiedSpan(e, options.timezone)}${e.allDay ? " | all-day" : ""} | ${shownSpan(e, options.timezone)} | source=${e.source}${apple(e)}`
  )
  const header = `## Events (${String(list.events.length)} of ${String(list.matched)} match)`
  return [
    "\n\nEvents you may refer to:\n",
    fence(toMaterial([header, ...lines].join("\n"), { source: "document" })),
  ]
}
