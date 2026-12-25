import type { Intent } from "@eido/schemas"
import { localDateTime, momentAt, parseTime } from "../brief/local-time"
import type { ProposalFailure } from "./prompt"

// The times a model writes into an intent. An intent carries moments, each an RFC 3339 time with an
// offset, and a small model gets the offset wrong in ways code can tell apart: it was told the
// owner's clock, so a time it writes is the time the owner means.

/** The offset a date-time was written with: "Z" or "-05:00". */
const offsetOf = (value: string): string =>
  /(?:[Zz]|[+-]\d{2}:\d{2})$/.exec(value)?.[0].toUpperCase() ?? ""

/** Whether the clock in `timezone` has `value`'s offset at `at`. */
function hasOffset(value: string, at: number, timezone: string): boolean {
  const offset = offsetOf(value)
  const own = offsetOf(localDateTime(new Date(at), timezone))
  return offset === own || (offset === "Z" && own === "+00:00")
}

/**
 * `value` with the offset the owner's clock has at that time. The offset it has in the other season
 * is the usual slip, "tomorrow at 9" written with today's offset the night the clocks change:
 * the hour stays and the offset is put right. Any other offset is another zone's time, or a moment in
 * UTC, and undefined is returned: only the model can say which it meant.
 */
function onOwnersClock(value: string, timezone: string): string | undefined {
  const at = Date.parse(value)
  if (hasOffset(value, at, timezone)) return value
  // One of these is in winter and the other in summer, whichever half of the world it is.
  const slip = [0, 6].some((month) =>
    hasOffset(value, Date.UTC(Number(value.slice(0, 4)), month, 1), timezone)
  )
  if (!slip || offsetOf(value) === "Z") return undefined
  const moment = momentAt(
    value.slice(0, 10),
    parseTime(value.slice(11, 16)),
    timezone
  )
  moment.setUTCSeconds(Number(value.slice(17, 19)))
  return localDateTime(moment, timezone)
}

/** An all-day bound whose UTC date is the date it is written with. */
function asDate(value: string): string {
  const date = value.slice(0, 10)
  return new Date(value).toISOString().startsWith(date)
    ? value
    : `${date}T00:00:00Z`
}

/** The code of a time written on another clock than the owner's. */
const NOT_LOCAL = "time_not_local"

export interface OwnersTimes {
  intent: Intent
  /** The times that are on another clock. They stand in `intent` as written. */
  failures: ProposalFailure[]
}

/**
 * The intent with each of its moments on the owner's clock. An all-day event is dates, read as
 * written: an invitation is sent with the UTC dates of its bounds, so those are made to agree. `at` is
 * the intent's path in the reply.
 */
export function onOwnersTime(
  intent: Intent,
  at: string,
  timezone: string
): OwnersTimes {
  const failures: ProposalFailure[] = []
  const moment = (field: string, value: string): string => {
    const own = onOwnersClock(value, timezone)
    if (own !== undefined) return own
    failures.push({ code: NOT_LOCAL, path: `${at}.args.${field}` })
    return value
  }
  const span = (args: { start?: string; end?: string; allDay?: boolean }) => {
    const bound = (field: "start" | "end") => {
      const value = args[field]
      if (value === undefined) return {}
      return {
        [field]: args.allDay === true ? asDate(value) : moment(field, value),
      }
    }
    return { ...bound("start"), ...bound("end") }
  }
  const due = (args: { due?: string }) =>
    args.due === undefined ? {} : { due: moment("due", args.due) }
  const placed = (): Intent => {
    switch (intent.kind) {
      case "calendar.create":
        return { ...intent, args: { ...intent.args, ...span(intent.args) } }
      case "calendar.edit":
        return { ...intent, args: { ...intent.args, ...span(intent.args) } }
      case "apple.event_create":
        return intent.args.allDay
          ? intent
          : { ...intent, args: { ...intent.args, ...span(intent.args) } }
      case "apple.event_update":
        return intent.args.allDay
          ? intent
          : { ...intent, args: { ...intent.args, ...span(intent.args) } }
      case "reminder.create":
        return { ...intent, args: { ...intent.args, ...due(intent.args) } }
      case "apple.reminder_create":
        return { ...intent, args: { ...intent.args, ...due(intent.args) } }
      default:
        return intent
    }
  }
  return { intent: placed(), failures }
}
