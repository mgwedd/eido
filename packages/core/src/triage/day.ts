import { addDays, localParts, momentAt } from "../brief/local-time"

/** The first instant at which the local date in `timezone` is `date`. */
export const firstInstantOf = (date: string, timezone: string): number =>
  momentAt(date, 0, timezone).getTime()

/** A local calendar day: its date and its [start, end) instants as ISO strings. */
export type LocalDay = { date: string; start: string; end: string }

/** The local calendar day containing `now`. */
export function localDay(now: Date, timezone: string): LocalDay {
  return dayOf(localParts(now, timezone).date, timezone)
}

/** The local calendar day `date` (YYYY-MM-DD) in `timezone`. */
export function dayOf(date: string, timezone: string): LocalDay {
  return {
    date,
    start: new Date(firstInstantOf(date, timezone)).toISOString(),
    end: new Date(firstInstantOf(addDays(date, 1), timezone)).toISOString(),
  }
}
