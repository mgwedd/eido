import type {
  CoreApiMailRow,
  CoreApiMailSender,
  CoreApiPreparedReplies,
  CoreApiReplyPreparation,
} from "@eido/schemas"

const DAY_MS = 86_400_000

/** A calendar day (`YYYY-MM-DD`) or an instant as a local date, or null when it is neither. */
function localDay(value: string): Date | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  const date = day
    ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
    : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/** Whole calendar days from `date` to `now`; negative for a day to come. Rounded, so a clock change does not shift it. */
function daysSince(date: Date, now: Date): number {
  const midnight = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  return Math.round((midnight(now) - midnight(date)) / DAY_MS)
}

/** Past this many days a day needs its year: before it, "Jan 4" can only be the nearest one. */
const YEAR_AFTER_DAYS = 180

/** "Nov 28", with the year when the day is far away. */
export function shortDay(value: string, now: Date): string {
  const date = localDay(value)
  if (date === null) return ""
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(Math.abs(daysSince(date, now)) > YEAR_AFTER_DAYS
      ? { year: "numeric" }
      : {}),
  })
}

/** How long a reply has been owed: "Today", "1 day", "4 days". */
export function waitingAge(value: string | null, now: Date): string {
  const date = value === null ? null : localDay(value)
  if (date === null) return ""
  const days = daysSince(date, now)
  if (days <= 0) return "Today"
  return days === 1 ? "1 day" : `${days} days`
}

/** When a message came: "Today", "Yesterday", then the day. */
export function messageDay(value: string | null, now: Date): string {
  const date = value === null ? null : localDay(value)
  if (value === null || date === null) return ""
  const days = daysSince(date, now)
  if (days === 0) return "Today"
  if (days === 1) return "Yesterday"
  return shortDay(value, now)
}

/** "Nov 28, 2:05 PM" for a message in a thread. */
export function messageTime(value: string | null, now: Date): string {
  const date = value === null ? null : localDay(value)
  if (value === null || date === null) return ""
  const time = date.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  })
  return `${shortDay(value, now)}, ${time}`
}

/** A day to come within the week by its name, else its date: "Friday", "Jan 4". */
function dayName(value: string, now: Date): string {
  const date = localDay(value)
  if (date === null) return ""
  const ahead = -daysSince(date, now)
  if (ahead === 0) return "today"
  if (ahead === 1) return "tomorrow"
  return ahead > 1 && ahead < 7
    ? date.toLocaleDateString("en-US", { weekday: "long" })
    : shortDay(value, now)
}

const isPast = (value: string, now: Date) => {
  const date = localDay(value)
  return date !== null && daysSince(date, now) > 0
}

/** The list chip for an owed reply's deadline. */
export function answerBy(day: string, now: Date): string {
  return isPast(day, now)
    ? `Answer was due ${shortDay(day, now)}`
    : `Answer by ${dayName(day, now)}`
}

/** The same deadline beside what the other person wants. */
export function byDay(day: string, now: Date): string {
  return isPast(day, now)
    ? `Was due ${shortDay(day, now)}`
    : `By ${dayName(day, now)}`
}

export function dueLabel(day: string, now: Date): string {
  if (isPast(day, now)) return `Was due ${shortDay(day, now)}`
  const name = dayName(day, now)
  return `Due ${name === "today" || name === "tomorrow" ? name : shortDay(day, now)}`
}

export const countOf = (count: number, one: string): string =>
  `${count} ${one}${count === 1 ? "" : "s"}`

/** Whether a sender row is for mail that names no sender. Core cannot mark it: it has no address. */
export const isUnnamed = (sender: Pick<CoreApiMailSender, "address">) =>
  sender.address === "unknown"

export function senderName(
  sender: CoreApiMailRow["sender"] | CoreApiMailSender
): string {
  if (sender.name !== null) return sender.name
  return sender.address === null || isUnnamed({ address: sender.address })
    ? "Unknown sender"
    : sender.address
}

type Related = CoreApiReplyPreparation["related"][number]

export function relatedReason(related: Related): string {
  switch (related.reason) {
    case "same_reference":
      return `Reference ${related.detail}`
    case "same_subject":
      return "Same subject"
    case "same_person":
      return "Same sender"
    case "search_match":
      return `Mentions ${related.detail}`
  }
}

export function relatedTitle(related: Related, now: Date): string {
  const title = related.title ?? "Untitled"
  const day = related.date === null ? "" : shortDay(related.date, now)
  return day === "" ? title : `${title}, ${day}`
}

type Failure = NonNullable<CoreApiPreparedReplies["replies"][number]["failure"]>

const FAILURES: Readonly<Record<Failure["reason"], string>> = {
  no_reply_address: "No drafts: the message names no address to reply to.",
  cut_short: "No drafts: the model stopped before it finished.",
  refused_by_checks: "No drafts: what the model wrote failed the checks.",
  model_error: "No drafts: the local model could not run.",
}

export function preparationFailure(failure: Failure | null): string {
  if (failure === null) return "No drafts."
  return failure.willRetry
    ? `${FAILURES[failure.reason]} Eido will try again.`
    : FAILURES[failure.reason]
}
