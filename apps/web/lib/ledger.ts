import { daysTo } from "@/lib/bill-line"
import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiError,
  validateCoreApiObligationList,
  validateCoreApiObligationState,
  type CoreApiError,
  type CoreApiObligationList,
} from "@eido/schemas"

export type ObligationItem = CoreApiObligationList["obligations"][number]
export type ObligationStatus = "open" | "done" | "dismissed"
export type ObligationStatusFilter = "all" | ObligationStatus

export const STATUS_FILTERS = ["all", "open", "done", "dismissed"] as const

/** The `status` an address asks for; what is still open when it asks for none eido has. */
export function parseStatusParam(
  raw: string | undefined
): ObligationStatusFilter {
  return STATUS_FILTERS.find((status) => status === raw) ?? "open"
}

const OBLIGATIONS_URL = "/api/core/obligations"

export interface LoadLedgerOptions {
  id?: number
  entity?: string
  status?: ObligationStatusFilter
  direction?: "owed" | "waiting"
  /** Newest source mail first; the default is earliest due first. */
  order?: "newest"
  limit?: number
  offset?: number
}

export type LedgerLoadResult =
  | { status: "ok"; data: CoreApiObligationList }
  | { status: "unauthenticated" }
  | { status: "error"; message: string }

/**
 * Loads obligations from core over HTTP.
 */
export async function loadLedgerObligations(
  signal: AbortSignal,
  options: LoadLedgerOptions = {}
): Promise<LedgerLoadResult> {
  try {
    const origin =
      typeof window !== "undefined"
        ? window.location.origin
        : "http://localhost"
    const url = new URL(OBLIGATIONS_URL, origin)
    if (typeof options.id === "number") {
      url.searchParams.set("id", String(options.id))
    }
    if (options.entity && options.entity !== "all") {
      url.searchParams.set("entity", options.entity)
    }
    if (options.status && options.status !== "all") {
      url.searchParams.set("status", options.status)
    }
    if (options.direction) {
      url.searchParams.set("direction", options.direction)
    }
    if (options.order) {
      url.searchParams.set("order", options.order)
    }
    if (typeof options.limit === "number") {
      url.searchParams.set("limit", String(options.limit))
    }
    if (typeof options.offset === "number" && options.offset > 0) {
      url.searchParams.set("offset", String(options.offset))
    }

    const response = await tracedFetch(url.toString(), {
      cache: "no-store",
      signal,
    })

    if (response.status === 401) {
      return { status: "unauthenticated" }
    }
    if (!response.ok) {
      return {
        status: "error",
        message: `HTTP ${response.status}`,
      }
    }

    const body: unknown = await response.json()
    const parsed = validateCoreApiObligationList(body)
    if (!parsed.ok) {
      return {
        status: "error",
        message: `Invalid schema: ${parsed.errors.join("; ")}`,
      }
    }

    return { status: "ok", data: parsed.value }
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error
    }
    return {
      status: "error",
      message: error instanceof Error ? error.message : "Network error",
    }
  }
}

/** The most core sends at once. */
const MOST_ROWS = 200

/** A bill, a date or a renewal: anything in the ledger but a reply, which is a list of its own. */
export const isBill = (row: ObligationItem): boolean => row.direction === null

/** Every open bill and date, and those already paid whose day is `today` or later. */
export async function loadBills(
  signal: AbortSignal,
  today: Date,
  entity?: string
): Promise<
  | { status: "ok"; open: ObligationItem[]; paidAhead: ObligationItem[] }
  | { status: "unauthenticated" }
  | { status: "error" }
> {
  const filter = entity === undefined ? {} : { entity }
  // The newest are asked for, since core lists the rest from the oldest date on.
  const paid = loadLedgerObligations(signal, {
    ...filter,
    status: "done",
    order: "newest",
    limit: MOST_ROWS,
  }).catch(() => null)
  const open: ObligationItem[] = []
  let offset: number | null = 0
  while (offset !== null) {
    const result: LedgerLoadResult = await loadLedgerObligations(signal, {
      ...filter,
      status: "open",
      limit: MOST_ROWS,
      offset,
    })
    if (result.status === "unauthenticated") return result
    if (result.status === "error") return { status: "error" }
    open.push(...result.data.obligations.filter(isBill))
    offset = result.data.nextOffset
  }
  const done = await paid
  return {
    status: "ok",
    open,
    // Only for the line: without them it still shows what is to be paid.
    paidAhead:
      done?.status === "ok"
        ? done.data.obligations.filter(
            (row) =>
              isBill(row) && row.dueAt !== null && daysTo(row.dueAt, today) >= 0
          )
        : [],
  }
}

/**
 * Reads the `obligation` address parameter: `undefined` when absent, `null` when it is not a
 * positive integer id (no obligation can match it), else the id.
 */
export function parseObligationParam(
  raw: string | undefined
): number | null | undefined {
  if (raw === undefined) return undefined
  if (!/^[1-9][0-9]*$/.test(raw)) return null
  const id = Number(raw)
  return Number.isSafeInteger(id) ? id : null
}

/** The local state changes core has for an obligation, and the status each leaves it in. */
const CHANGED_TO = { done: "done", resolve: "done", reopen: "open" } as const
export type ObligationChange = keyof typeof CHANGED_TO

export type ObligationChangeFailure =
  CoreApiError["error"]["code"] | "network" | "unreadable"

/** What one change came to. `changed` only for a 200 that says this obligation is in the new state. */
export type ObligationChangeOutcome =
  { status: "changed" } | { status: "failed"; reason: ObligationChangeFailure }

/** Changes an obligation's state in core. It is local and reversible, never an external write. */
export async function requestObligationChange(
  obligationId: number,
  change: ObligationChange
): Promise<ObligationChangeOutcome> {
  let response: Response
  try {
    response = await tracedFetch(
      `${OBLIGATIONS_URL}/${obligationId}/${change}`,
      {
        method: "POST",
        cache: "no-store",
        // Core refuses a change that is not JSON, and wants the body empty.
        headers: { "content-type": "application/json" },
        body: "{}",
      }
    )
  } catch {
    return { status: "failed", reason: "network" }
  }

  if (response.status === 401) {
    return { status: "failed", reason: "unauthenticated" }
  }

  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { status: "failed", reason: "unreadable" }
  }

  if (response.status === 200) {
    const state = validateCoreApiObligationState(body)
    if (
      !state.ok ||
      state.value.id !== obligationId ||
      state.value.status !== CHANGED_TO[change]
    ) {
      return { status: "failed", reason: "unreadable" }
    }
    return { status: "changed" }
  }

  const error = validateCoreApiError(body)
  if (!error.ok) return { status: "failed", reason: "unreadable" }
  return { status: "failed", reason: error.value.error.code }
}
