import { addDays, localParts, momentAt } from "../brief/local-time"

/** The first instant at which the local date in `timezone` is `date`. */
export const firstInstantOf = (date: string, timezone: string): number =>
  momentAt(date, 0, timezone).getTime()

/** The local calendar day containing `now`: its date and its [start, end) instants as ISO strings. */
export function localDay(
  now: Date,
  timezone: string
): { date: string; start: string; end: string } {
  const { date } = localParts(now, timezone)
  return {
    date,
    start: new Date(firstInstantOf(date, timezone)).toISOString(),
    end: new Date(firstInstantOf(addDays(date, 1), timezone)).toISOString(),
  }
}
