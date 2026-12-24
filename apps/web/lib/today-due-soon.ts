import { notPaidKey } from "@/lib/looks-paid"
import { thingHref } from "@/lib/things"
import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiEntityList,
  validateCoreApiTodayDueSoon,
  type CoreApiEntityList,
  type CoreApiTodayDueSoon,
  type SourceSpan,
} from "@eido/schemas"

export type DueSoonEntry = CoreApiTodayDueSoon["entries"][number]

export interface FilterEntity {
  id: string
  name: string
  kind?: string
  tag?: string
}

const DUE_SOON_URL = "/api/core/today/due-soon"
export const ENTITIES_URL = "/api/core/entities"
/** The most core sends at once, so what is due today is on the page however much is overdue. */
const DUE_SOON_PAGE = 200
export const DUE_SOON_LIMIT = 5
export const LOCAL_STORAGE_ENTITY_KEY = "eido-today-entity"

export interface DueTextResult {
  text: string
  isOverdue: boolean
}

const MONTH_NAMES = [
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
] as const

/** Whole days from the calendar date of `now` on this device to `dueAt`; negative when it has passed. */
export function daysUntil(dueAt: string, now: Date): number {
  const [year, month, day] = dueAt.split("-").map(Number)
  return Math.round(
    (Date.UTC(year ?? 0, (month ?? 1) - 1, day) -
      Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) /
      86_400_000
  )
}

/**
 * Calculates due date display text in long (desktop) and short (phone) forms.
 * - Overdue shows "N days overdue" in red (short: "N d overdue").
 * - Due today or tomorrow shows "Today" or "Tomorrow" in both forms.
 * - Due within 30 days shows "Mon D · in N days" (short: "Mon D").
 * - Otherwise date alone ("Mon D"), with the year only when not the current year.
 */
export function formatDueText(
  dueAt: string,
  now: Date,
  form: "long" | "short"
): DueTextResult {
  const [yearStr, monthStr, dayStr] = dueAt.split("-")
  const dueYear = Number(yearStr)
  const dueMonth = Number(monthStr) - 1
  const dueDay = Number(dayStr)

  const nowYear = now.getFullYear()
  const diffDays = daysUntil(dueAt, now)

  const mon = MONTH_NAMES[dueMonth] ?? ""
  const monD = `${mon} ${dueDay}`
  const monDYear = dueYear === nowYear ? monD : `${monD}, ${dueYear}`

  if (diffDays < 0) {
    const days = Math.abs(diffDays)
    return {
      text:
        form === "short"
          ? `${days} d overdue`
          : `${days} ${days === 1 ? "day" : "days"} overdue`,
      isOverdue: true,
    }
  }

  if (diffDays <= 1)
    return { text: diffDays === 0 ? "Today" : "Tomorrow", isOverdue: false }

  if (diffDays <= 30) {
    if (form === "short") {
      return {
        text: monDYear,
        isOverdue: false,
      }
    }
    return {
      text: `${monDYear} · in ${diffDays} days`,
      isOverdue: false,
    }
  }

  return {
    text: monDYear,
    isOverdue: false,
  }
}

export type StatusChipVariant = "draft-ready" | "tracking" | "open" | "neutral"

export interface StatusChipResult {
  label: string
  variant: StatusChipVariant
}

/**
 * Maps obligation status to design status chip:
 * - Draft ready (orange): open obligation with pending proactive intent
 * - Tracking (blue): open obligation with direction = 'waiting'
 * - Open (neutral): any other open obligation
 * - Done / Dismissed: neutral
 * - Any unexpected status renders with raw text
 */
export function obligationStatusChip(options: {
  status?: string
  direction?: "owed" | "waiting" | null
  hasPendingDraft?: boolean
}): StatusChipResult {
  const status = options.status ?? "open"
  if (status === "open") {
    if (options.hasPendingDraft) {
      return { label: "Draft ready", variant: "draft-ready" }
    }
    if (options.direction === "waiting") {
      return { label: "Tracking", variant: "tracking" }
    }
    return { label: "Open", variant: "open" }
  }
  if (status === "done") {
    return { label: "Done", variant: "neutral" }
  }
  if (status === "dismissed") {
    return { label: "Dismissed", variant: "neutral" }
  }
  return { label: status, variant: "neutral" }
}

/** Filter entries by entity ID, or return all when entityId is "all" or empty. */
export function filterDueSoon(
  entries: readonly DueSoonEntry[],
  entityId: string
): DueSoonEntry[] {
  if (!entityId || entityId === "all") return [...entries]
  return entries.filter((entry) => entry.entity.id === entityId)
}

/** Sort obligations by due date ascending (overdue first), then by id. */
export function sortDueSoon(entries: readonly DueSoonEntry[]): DueSoonEntry[] {
  return [...entries].sort((a, b) => {
    if (a.dueAt !== b.dueAt) {
      return a.dueAt.localeCompare(b.dueAt)
    }
    return a.id - b.id
  })
}

/**
 * The rows the card shows: the first `limit`, and always what is due on
 * `today` or the day after, which older overdue rows would otherwise push out.
 */
export function limitDueSoon(
  entries: readonly DueSoonEntry[],
  limit: number,
  today: Date
): DueSoonEntry[] {
  return entries.filter((entry, index) => {
    if (index < limit) return true
    const days = daysUntil(entry.dueAt, today)
    return days === 0 || days === 1
  })
}

/** "6 more", or "150+ more" when core has rows beyond the page it sent. */
export function moreDueText(hidden: number, truncated: boolean): string {
  return `${hidden}${truncated ? "+" : ""} more`
}

/** The open bills and dates, for the entity the list is filtered to. */
export function openLedgerUrl(entityId: string): string {
  return thingHref("bills", {
    ...(entityId && entityId !== "all" ? { entity: entityId } : {}),
    status: "open",
  })
}

/**
 * The next bill the owner has to see to: the first open one that is theirs to act on and does not
 * look paid already, unless they said that it is not (`notPaid`).
 */
export function nextBill(
  entries: readonly DueSoonEntry[],
  notPaid: readonly string[]
): DueSoonEntry | undefined {
  return sortDueSoon(entries).find(
    ({ id, direction, looksPaid }) =>
      direction !== "waiting" &&
      (looksPaid === undefined || notPaid.includes(notPaidKey(id, looksPaid)))
  )
}

/** What core answers when no profile says where the owner lives. */
export const NO_TIMEZONE = "Etc/UTC"

/** The owner's own calendar date, as core counts it, and the time zone it is read in. */
export interface OwnerDay {
  date: Date
  timeZone: string
}

/** The day it is for the owner, or undefined when their profile has no time zone: then this device's counts. */
export function ownerDay(
  page: Pick<CoreApiTodayDueSoon, "timezone" | "fromDate">
): OwnerDay | undefined {
  if (page.timezone === NO_TIMEZONE) return undefined
  const [year, month, day] = page.fromDate.split("-").map(Number)
  if (year === undefined || month === undefined || day === undefined)
    return undefined
  return { date: new Date(year, month - 1, day), timeZone: page.timezone }
}

/** Opens the source document at the given span. */
export function documentSpanUrl(documentId: string, span: SourceSpan): string {
  return thingHref("document", {
    id: documentId,
    start: String(span.start),
    end: String(span.end),
  })
}

export type DueSoonState =
  | { status: "loading" }
  | { status: "error" }
  | {
      status: "ready"
      entries: DueSoonEntry[]
      entities: FilterEntity[]
      /** Absent when the profile has no time zone. */
      today?: OwnerDay | undefined
      /** Core has more rows than it sent. */
      truncated?: boolean
    }

export async function loadDueSoon(
  signal: AbortSignal
): Promise<
  | { status: "ok"; data: CoreApiTodayDueSoon }
  | { status: "unauthenticated" }
  | { status: "error" }
> {
  try {
    const url = new URL(DUE_SOON_URL, window.location.origin)
    url.searchParams.set("limit", String(DUE_SOON_PAGE))
    const response = await tracedFetch(url.toString(), {
      cache: "no-store",
      signal,
    })
    if (response.status === 401) return { status: "unauthenticated" }
    if (!response.ok) return { status: "error" }
    const parsed = validateCoreApiTodayDueSoon(await response.json())
    return parsed.ok
      ? { status: "ok", data: parsed.value }
      : { status: "error" }
  } catch {
    return { status: "error" }
  }
}

export async function loadEntities(
  signal: AbortSignal
): Promise<
  | { status: "ok"; entities: CoreApiEntityList["entities"] }
  | { status: "unauthenticated" }
  | { status: "error" }
> {
  try {
    const response = await tracedFetch(ENTITIES_URL, {
      cache: "no-store",
      signal,
    })
    if (response.status === 401) return { status: "unauthenticated" }
    if (!response.ok) return { status: "error" }
    const parsed = validateCoreApiEntityList(await response.json())
    return parsed.ok
      ? { status: "ok", entities: parsed.value.entities }
      : { status: "error" }
  } catch {
    return { status: "error" }
  }
}

/** What is due with the businesses to filter it by, for the owner's own day. */
export async function loadDuePage(
  signal: AbortSignal
): Promise<
  | Extract<DueSoonState, { status: "ready" }>
  | { status: "error" }
  | { status: "unauthenticated" }
> {
  const [due, listed] = await Promise.all([
    loadDueSoon(signal),
    loadEntities(signal),
  ])
  if (due.status === "unauthenticated" || listed.status === "unauthenticated")
    return { status: "unauthenticated" }
  if (due.status === "error") return { status: "error" }
  const entities = new Map<string, FilterEntity>(
    (listed.status === "ok" ? listed.entities : []).map((entity) => [
      entity.id,
      entity,
    ])
  )
  // A bill can name a business the list of them does not have, or that could not be read.
  for (const { entity } of due.data.entries)
    if (!entities.has(entity.id)) entities.set(entity.id, entity)
  return {
    status: "ready",
    entries: due.data.entries,
    entities: [...entities.values()],
    today: ownerDay(due.data),
    truncated: due.data.nextOffset !== null,
  }
}
