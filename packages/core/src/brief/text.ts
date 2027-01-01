import { localParts } from "@eido/schemas"
import type { ReplyDirection } from "../index/counterparty"
import type { BriefMoreKind } from "./types"

// The wording of a brief line, from ledger fields only (#1412).

const MAX_TEXT = 140
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")

export function clip(value: string): string {
  const flat = value.replace(/\s+/g, " ").trim()
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat
}

export const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`

/** The local calendar date of a stored date or timestamp; null when it is neither. */
export function localDay(value: string, timezone: string): string | null {
  if (DATE_ONLY.test(value)) return value
  const at = new Date(value)
  return Number.isNaN(at.getTime()) ? null : localParts(at, timezone).date
}

/** "Dec 14", with the year only when it is not the year of `today`. Both are YYYY-MM-DD. */
export function formatDay(day: string, today: string): string {
  const [year, month, date] = day.split("-")
  const short = `${MONTHS[Number(month) - 1] ?? ""} ${Number(date)}`
  return year === today.slice(0, 4) ? short : `${short}, ${year ?? ""}`
}

/** An obligation's action with its party after it, unless the action already names them. */
export function obligationLabel(
  action: string,
  party: string | null,
  name: string | null
): string {
  const label = clip(action)
  const said = [party, name].some(
    (who) => who !== null && label.toLowerCase().includes(who.toLowerCase())
  )
  const who = name ?? party
  return said || who === null || who.trim() === "" ? label : `${label} (${who})`
}

/** "Reply to Avery Quinn: Venue options, waiting 3 days". `waited` is whole calendar days. */
export function replyLabel(reply: {
  direction: ReplyDirection
  who: string | null
  subject: string | null
  waited: number | null
}): string {
  const { direction, who, waited } = reply
  const head =
    direction === "owed"
      ? who === null
        ? "Reply owed"
        : `Reply to ${who}`
      : who === null
        ? "Waiting for an answer"
        : `Waiting on ${who}`
  const subject = clip(reply.subject ?? "")
  const titled = subject === "" ? head : `${head}: ${subject}`
  if (waited === null) return titled
  const lead = direction === "owed" ? "waiting" : "for"
  return waited === 0
    ? `${titled}, since today`
    : `${titled}, ${lead} ${plural(waited, "day", "days")}`
}

/** "3 more replies", "3 more due soon" or "3 more". */
export function moreText(count: number, of: BriefMoreKind): string {
  if (of === "replies") return plural(count, "more reply", "more replies")
  return of === "due" ? `${count} more due soon` : `${count} more`
}
