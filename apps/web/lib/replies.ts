import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiError,
  validateCoreApiReplyDraftResponse,
  type CoreApiError,
  type CoreApiReplyDraftRequest,
} from "@eido/schemas"
import type { Connector } from "@/lib/connectors"
import type { ObligationChangeFailure, ObligationItem } from "@/lib/ledger"

/**
 * Extracts a display subject for a reply obligation.
 * Prefers the source document title if present, otherwise strips the prefix
 * from the stored action string, or falls back to the action itself.
 */
export function getReplySubject(row: ObligationItem): string {
  if (row.source?.title && row.source.title.trim()) {
    return row.source.title.trim()
  }

  if (row.direction === "waiting") {
    const match = /^Waiting on [^:]+:\s*(.*)$/.exec(row.action)
    if (match?.[1] && match[1].trim()) {
      return match[1].trim()
    }
  }

  if (row.direction === "owed") {
    const match = /^Reply to [^:]+:\s*(.*)$/.exec(row.action)
    if (match?.[1] && match[1].trim()) {
      return match[1].trim()
    }
  }

  return row.action
}

/**
 * Sorts reply obligations newest first. A reply's due date is its mail's date plus a fixed delay
 * per direction, so a later due date is a newer mail; rows without one go last.
 */
export function sortReplies(
  items: readonly ObligationItem[]
): ObligationItem[] {
  return [...items].sort((a, b) => {
    if (a.dueAt !== b.dueAt) {
      if (!a.dueAt) return 1
      if (!b.dueAt) return -1
      return b.dueAt.localeCompare(a.dueAt)
    }
    return b.id - a.id
  })
}

/**
 * The row id the `j` (next) or `k` (previous) key moves focus to. With nothing focused either key
 * lands on the first row; at either end focus stays put. No rows, no focus.
 */
export function moveRowFocus(
  ids: readonly number[],
  current: number | null,
  direction: "next" | "previous"
): number | null {
  const first = ids[0]
  if (first === undefined) return null
  const index = current === null ? -1 : ids.indexOf(current)
  if (index === -1) return first
  const target = direction === "next" ? index + 1 : index - 1
  return ids[Math.min(Math.max(target, 0), ids.length - 1)] ?? first
}

/** How long ago the mail came, in this device's days: "today", "1 day", "12 days". */
export function waitedText(occurredAt: string, now: Date): string | null {
  const then = new Date(occurredAt)
  if (Number.isNaN(then.getTime())) return null
  const day = (date: Date) =>
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
  const days = Math.max(0, Math.round((day(now) - day(then)) / 86_400_000))
  return days === 0 ? "today" : days === 1 ? "1 day" : `${String(days)} days`
}

/** Core's draft-reply route, reached through the web's core proxy. */
const DRAFT_REPLY_URL = "/api/core/replies/draft"

export type DraftReplyErrorCode = CoreApiError["error"]["code"]

/**
 * What the row shows for one draft request. `saved` comes only from a 200 or 201 whose body is a
 * CoreApiReplyDraftResponse; every other answer is `failed` and the row stays retryable.
 */
export type DraftReplyOutcome =
  | { status: "saved"; activityHref: string; created: boolean }
  | {
      status: "failed"
      reason: DraftReplyErrorCode | "network" | "unreadable"
    }

/** One row's draft state in the view. A row with no entry is idle. */
export type DraftReplyState =
  | { status: "pending" }
  | { status: "saved"; activityHref: string }
  | { status: "failed"; reason: DraftReplyFailure }

export type DraftReplyFailure = Extract<
  DraftReplyOutcome,
  { status: "failed" }
>["reason"]

/**
 * Asks core to draft a reply for an owed-reply obligation. Core proposes one `email.draft`
 * intent (draft tier, never sent, no approval) and answers 201, or 200 with the existing one when
 * the thread already has a live draft.
 */
export async function requestDraftReply(
  obligationId: number
): Promise<DraftReplyOutcome> {
  let response: Response
  try {
    response = await tracedFetch(DRAFT_REPLY_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ obligationId } satisfies CoreApiReplyDraftRequest),
    })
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

  if (response.status === 200 || response.status === 201) {
    const parsed = validateCoreApiReplyDraftResponse(body)
    if (!parsed.ok) return { status: "failed", reason: "unreadable" }
    return {
      status: "saved",
      activityHref: parsed.value.activityHref,
      created: parsed.value.created,
    }
  }

  const error = validateCoreApiError(body)
  if (!error.ok) return { status: "failed", reason: "unreadable" }
  return { status: "failed", reason: error.value.error.code }
}

/** The row's message for a failed draft. Core's own message is not shown: it is for logs. */
export function draftFailureMessage(reason: DraftReplyFailure): string {
  switch (reason) {
    case "connector_paused":
      return "Mail connector paused. Nothing was drafted."
    case "no_draft":
      return "Eido could not write a draft for this thread. Try again."
    case "busy":
      return "Too many drafts this hour. Try again later."
    case "gate_unavailable":
      return "Gate unreachable. Nothing was saved. Try again."
    case "invalid_transition":
      return "This reply is no longer open. Reload the page."
    case "invalid":
      return "This thread cannot be drafted from here."
    case "not_found":
      return "Cannot draft this reply: it may be gone, or no local model is set up."
    case "unauthenticated":
      return "Sign in again to draft a reply."
    case "forbidden":
      return "You do not have access to draft replies."
    case "network":
      return "Connection lost. Nothing was saved. Try again."
    default:
      return "Draft failed. Nothing was saved. Try again."
  }
}

/** The row's message for a Done or Undo that failed. Core's own message is not shown: it is for logs. */
export function resolveFailureMessage(reason: ObligationChangeFailure): string {
  switch (reason) {
    case "not_found":
      return "This thread is gone. Reload the page."
    case "invalid_transition":
      return "This thread is no longer open. Reload the page."
    case "unauthenticated":
      return "Sign in again to change this thread."
    case "forbidden":
      return "You do not have access to change threads."
    case "network":
      return "Connection lost. Nothing was changed. Try again."
    default:
      return "Eido could not save this. Nothing was changed. Try again."
  }
}

/**
 * Returns a partial coverage notice if a relevant mail connector is paused/unhealthy/disabled.
 */
export function getPartialCoverageNotice(
  connectors: readonly Connector[]
): string | null {
  for (const c of connectors) {
    if (c.name === "proton-mail" && (c.health !== "healthy" || !c.enabled)) {
      return "Proton Mail paused: its threads are not included."
    }
    if (c.name === "gmail" && (c.health !== "healthy" || !c.enabled)) {
      return "Gmail paused: its threads are not included."
    }
  }
  return null
}
