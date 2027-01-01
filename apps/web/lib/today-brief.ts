import { thingHref } from "@/lib/things"
import { tracedFetch } from "@/lib/traced-fetch"
import { validateCoreApiBrief, type CoreApiBrief } from "@eido/schemas"

export type BriefLine = CoreApiBrief["lines"][number]
export type BriefItemLine = Extract<
  BriefLine,
  { kind: "overdue" | "due" | "changed" | "needs-you" }
>
export type BriefMoreLine = Extract<BriefLine, { kind: "more" }>
export type BriefDeferredLine = Extract<BriefLine, { kind: "deferred" }>

/**
 * The extraction whose confirm card a line opens: core emits its id as a decimal string
 * (`ledger.id`). A line whose id is not one has nothing to open.
 */
export function confirmExtractionId(line: BriefLine): number | null {
  if (line.kind === "more" || line.ledger.type !== "extraction") return null
  if (!/^[1-9][0-9]*$/.test(line.ledger.id)) return null
  const id = Number(line.ledger.id)
  return Number.isSafeInteger(id) ? id : null
}

/** Opens the bills at one of them. */
export function ledgerObligationUrl(obligationId: string): string {
  return thingHref("bills", { obligation: obligationId })
}

/**
 * What a brief row opens: the replies, the bill, or every bill. Null for an
 * extraction, whose confirm card core opens on request (`confirmExtractionId`).
 */
export function briefLineHref(
  line: BriefMoreLine | BriefDeferredLine | BriefItemLine
): string | null {
  if (line.kind === "more") {
    return thingHref(line.ledger.type === "replies" ? "replies" : "bills")
  }
  if (line.reply) return thingHref("replies")
  return line.ledger.type === "obligation"
    ? ledgerObligationUrl(line.ledger.id)
    : null
}

const BRIEF_URL = "/api/core/brief/latest"

/**
 * Filter out lines that lack a valid source link.
 * Acceptance criterion: A brief line without a source link is not rendered.
 */
export function filterRenderableBriefLines(
  lines: readonly BriefLine[]
): BriefLine[] {
  return lines.filter((line) => {
    if (line.kind === "more") return true
    if (line.kind === "deferred") {
      return (
        line.ledger.type === "obligation" || confirmExtractionId(line) !== null
      )
    }
    return (
      "source" in line &&
      Boolean(line.source) &&
      typeof line.source.documentId === "string" &&
      line.source.documentId.length === 64 &&
      Boolean(line.source.span) &&
      typeof line.source.span.start === "number" &&
      typeof line.source.span.end === "number"
    )
  })
}

/** How many things the brief holds, with those a line only counts. */
export const briefCount = ({ lines }: Pick<CoreApiBrief, "lines">): number =>
  filterRenderableBriefLines(lines).reduce(
    (sum, line) => sum + (line.kind === "more" ? line.count : 1),
    0
  )

/** Formats generation time, e.g. "7:02 AM", in `timeZone` or this device's. */
export function formatBriefTime(isoString: string, timeZone?: string): string {
  try {
    const date = new Date(isoString)
    if (isNaN(date.getTime())) return ""
    return new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit",
      timeZone,
    }).format(date)
  } catch {
    return ""
  }
}

/** Formats an earlier calendar date (YYYY-MM-DD), e.g. "Oct 17". */
export function formatBriefDate(dateString: string): string {
  const [yearStr, monthStr, dayStr] = dateString.split("-")
  const year = Number(yearStr)
  const month = Number(monthStr) - 1
  const day = Number(dayStr)
  if (isNaN(year) || isNaN(month) || isNaN(day)) return dateString

  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ]
  return `${months[month]} ${day}`
}

/** Checks whether the brief is from an earlier calendar date than today. */
export function isBriefFromEarlierDay(briefDate: string, now: Date): boolean {
  const nowYear = now.getFullYear()
  const nowMonth = String(now.getMonth() + 1).padStart(2, "0")
  const nowDay = String(now.getDate()).padStart(2, "0")
  const todayStr = `${nowYear}-${nowMonth}-${nowDay}`
  return briefDate < todayStr
}

/** Formats the header info line: generation time or "Date · Time" if earlier. */
export function formatBriefHeaderMeta(
  brief: Pick<CoreApiBrief, "date" | "generatedAt">,
  now: Date,
  timeZone?: string
): string {
  const time = formatBriefTime(brief.generatedAt, timeZone)
  if (isBriefFromEarlierDay(brief.date, now)) {
    const date = formatBriefDate(brief.date)
    return `${date} · ${time}`
  }
  return time
}

export type BriefState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "empty" }
  | {
      status: "ready"
      brief: CoreApiBrief
    }

export async function loadLatestBrief(
  signal: AbortSignal
): Promise<
  | { status: "ready"; brief: CoreApiBrief }
  | { status: "empty" }
  | { status: "unauthenticated" }
  | { status: "error" }
> {
  try {
    const response = await tracedFetch(BRIEF_URL, { cache: "no-store", signal })
    if (response.status === 401) return { status: "unauthenticated" }
    if (response.status === 404) return { status: "empty" }
    if (!response.ok) return { status: "error" }
    const parsed = validateCoreApiBrief(await response.json())
    if (!parsed.ok) return { status: "error" }
    return { status: "ready", brief: parsed.value }
  } catch {
    return { status: "error" }
  }
}
