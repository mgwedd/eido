import { thingHref } from "@/lib/things"
import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiError,
  validateCoreApiProposalRequest,
  validateCoreApiProposalResponse,
  validateGateProposeResult,
  type CoreApiProposalResponse,
} from "@eido/schemas"

/** The longest message core accepts, as a question or as a request (CoreApiProposalRequest.text). */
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
  /** Core lost the gate's answer: a change may wait, or may have been made. */
  | { status: "unconfirmed" }
  /** Core could not get an answer from the local model. */
  | { status: "model_down" }
  /** Core takes no more requests this hour. */
  | { status: "limited" }
  | { status: "error" }

/** The proxy answers 502 or 504 when it cannot reach core. */
const UNREACHABLE_STATUSES: ReadonlySet<number> = new Set([502, 504])

/**
 * Sends the owner's request to core's POST /proposals. A throwing fetch, a 502 or 504 from the
 * proxy and core's gate_unavailable all mean nothing reached the gate (unreachable), core's
 * unconfirmed that something may have; core's busy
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
    case "unconfirmed":
      return { status: "unconfirmed" }
    case "busy":
      return { status: "model_down" }
    case "rate_limited":
      return { status: "limited" }
    default:
      return { status: "error" }
  }
}

/** The longest title a to-do intent holds (ThingsAddTodoIntent). */
const TODO_TITLE_MAX = 500

/**
 * The owner's words as a to-do, with nothing read into them: the first line is the title and the
 * rest are the notes. A first line too long for a title is cut there and kept whole in the notes.
 */
export function todoAsWritten(text: string): {
  kind: "things.add_todo"
  args: { title: string; notes?: string }
} {
  const written = text.trim()
  const [first = "", ...rest] = written.split(/\r?\n/)
  const title = first.trim()
  const notes = title.length > TODO_TITLE_MAX ? written : rest.join("\n").trim()
  return {
    kind: "things.add_todo",
    args: {
      title: title.slice(0, TODO_TITLE_MAX),
      ...(notes === "" ? {} : { notes }),
    },
  }
}

/**
 * Proposes the owner's words as a Things to-do without the model, for when it gave no answer or
 * could not use them. It goes the way the document actions go (core's POST /intents), where every
 * proposal waits for the owner's approval.
 */
export async function proposeTodo(
  text: string,
  signal: AbortSignal
): Promise<ProposeResult> {
  const intent = todoAsWritten(text)
  let response: Response
  try {
    response = await tracedFetch("/api/core/intents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ intent, origin: "reactive" }),
      signal,
    })
  } catch {
    return { status: "unreachable" }
  }
  if (response.status === 401) return { status: "unauthenticated" }
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    if (UNREACHABLE_STATUSES.has(response.status))
      return { status: "unreachable" }
    const error = validateCoreApiError(body)
    switch (error.ok ? error.value.error.code : undefined) {
      case "gate_unavailable":
        return { status: "unreachable" }
      case "unconfirmed":
        return { status: "unconfirmed" }
      default:
        return { status: "error" }
    }
  }
  const stored = validateGateProposeResult(body)
  if (!stored.ok) return { status: "error" }
  const { id, tier, state } = stored.value
  return {
    status: "answered",
    response: {
      status: "proposed",
      intents: [
        {
          intentId: id,
          kind: intent.kind,
          title: intent.args.title,
          tier,
          state,
          activityHref: thingHref("done", { intent: id }),
        },
      ],
    },
  }
}

type ProposedIntent = CoreApiProposalResponse["intents"][number]

/** What became of one proposal, in the owner's words, with the next step when there is one. */
export function proposalOutcome({ state, reason }: ProposedIntent): string {
  switch (state) {
    case "executed":
      return "Done"
    case "pending":
      return "Sent for your approval"
    case "failed":
      return "It did not go through. What eido did says why."
    case "rejected":
      return rejectionMessage(reason) ?? "Not allowed, so nothing was done."
    case "proposed":
    case "approved":
      return "Started. What eido did says when it is done."
  }
}

/** "1 done · 2 sent for your approval": what the request came to, before the list of it. It stays on
 * screen while the owner decides below, so it says what happened, not what is still waiting. */
export function proposedMessage(intents: readonly ProposedIntent[]): string {
  const count = (...states: ProposedIntent["state"][]) =>
    intents.filter((intent) => states.includes(intent.state)).length
  const parts: [number, string][] = [
    [count("executed"), "done"],
    [count("proposed", "approved"), "started"],
    [count("pending"), "sent for your approval"],
    [count("failed"), "did not go through"],
    [count("rejected"), "not allowed"],
  ]
  return parts
    .filter(([n]) => n > 0)
    .map(([n, words]) => `${String(n)} ${words}`)
    .join(" · ")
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
