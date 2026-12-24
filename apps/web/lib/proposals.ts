import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiError,
  validateCoreApiProposalRequest,
  validateCoreApiProposalResponse,
  type CoreApiProposalResponse,
} from "@eido/schemas"

/** The longest request core accepts (CoreApiProposalRequest.text). */
export const REQUEST_MAX_LENGTH = 2000

/**
 * What the owner picked after core asked: a mail connector, an Apple calendar, an Apple
 * reminder list or a Things list (the Inbox, a project or an area). Picks made for one request stay with it, so a request core asks about twice
 * (a calendar, then a list) is sent with both.
 */
export interface ProposalPicks {
  connector?: string
  appleCalendar?: string
  appleReminderList?: string
  thingsList?: string
}

export type ProposeResult =
  | { status: "answered"; response: CoreApiProposalResponse }
  | { status: "unauthenticated" }
  | { status: "unreachable" }
  /** Core could not get an answer from the local model. */
  | { status: "model_down" }
  /** Core takes no more requests this hour. */
  | { status: "limited" }
  | { status: "error" }

/** The proxy answers 502 or 504 when it cannot reach core. */
const UNREACHABLE_STATUSES: ReadonlySet<number> = new Set([502, 504])

/**
 * Sends the owner's request to core's POST /proposals. A throwing fetch, a 502 or 504 from the
 * proxy and core's gate_unavailable all mean nothing reached the gate (unreachable); core's busy
 * means the local model gave no answer, and rate_limited that this hour's requests are used up. Every
 * other failure, including a reply that does not match the schema, is a plain error. `picks` are the
 * choices the owner made after core answered `needs_connector` or `needs_choice`.
 */
export async function requestProposals(
  text: string,
  signal: AbortSignal,
  picks: ProposalPicks = {}
): Promise<ProposeResult> {
  const { connector, ...lists } = picks
  const request = validateCoreApiProposalRequest({
    text,
    ...(connector === undefined ? {} : { connector }),
    ...(Object.keys(lists).length === 0 ? {} : { picks: lists }),
  })
  if (!request.ok) return { status: "error" }
  let response: Response
  try {
    response = await tracedFetch("/api/core/proposals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(request.value),
      signal,
    })
  } catch {
    return { status: "unreachable" }
  }
  const body: unknown = await response.json().catch(() => null)
  if (response.ok) {
    const checked = validateCoreApiProposalResponse(body)
    return checked.ok
      ? { status: "answered", response: checked.value }
      : { status: "error" }
  }
  if (response.status === 401) return { status: "unauthenticated" }
  if (UNREACHABLE_STATUSES.has(response.status))
    return { status: "unreachable" }
  const error = validateCoreApiError(body)
  if (!error.ok) return { status: "error" }
  switch (error.value.error.code) {
    case "gate_unavailable":
      return { status: "unreachable" }
    case "busy":
      return { status: "model_down" }
    case "rate_limited":
      return { status: "limited" }
    default:
      return { status: "error" }
  }
}

/** "Proposed 1 action." / "Proposed 2 actions." */
export function proposedMessage(count: number): string {
  return `Proposed ${String(count)} ${count === 1 ? "action" : "actions"}.`
}

/** Shown on a rejected intent whose reason has words of its own; any other reason shows none. */
export function rejectionMessage(reason: string | undefined): string | null {
  switch (reason) {
    case "ambiguous_operation":
      return "Eido couldn't tell which mail connector to use for this email."
    case "no_writer":
      return "Eido isn't set up to do this."
    default:
      return null
  }
}
