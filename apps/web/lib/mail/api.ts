import {
  validateCoreApiError,
  validateCoreApiMailArchiveResponse,
  validateCoreApiMailCount,
  validateCoreApiMailList,
  validateCoreApiMailSenderResponse,
  validateCoreApiMailThread,
  validateCoreApiObligationState,
  validateCoreApiPreparedReplies,
  validateCoreApiReplyDraftResponse,
  type CoreApiError,
  type CoreApiMailArchiveRequest,
  type CoreApiMailArchiveResponse,
  type CoreApiMailCount,
  type CoreApiMailList,
  type CoreApiMailLiveIntent,
  type CoreApiMailSenderRequest,
  type CoreApiMailSenderResponse,
  type CoreApiMailThread,
  type CoreApiObligationState,
  type CoreApiPreparedReplies,
  type CoreApiReplyDraftRequest,
  type CoreApiReplyDraftResponse,
} from "@eido/schemas"
import { filterParams, type MailFilters } from "@/lib/mail/filters"
import { tracedFetch } from "@/lib/traced-fetch"

const CORE = "/api/core"

/**
 * Why a call has no answer: core's own code, or one raised here. `unreachable` covers both a
 * failed fetch and a server error that is not core's (the web's proxy when core is down).
 */
export type MailFailure =
  CoreApiError["error"]["code"] | "unreachable" | "unreadable" | "aborted"

export type MailAnswer<T> =
  | { ok: true; value: T }
  | { ok: false; reason: MailFailure; live?: CoreApiMailLiveIntent }

type Validate<T> = (
  input: unknown
) => { ok: true; value: T } | { ok: false; errors: unknown }

async function call<T>(
  path: string,
  validate: Validate<T>,
  init: { method?: string; body?: unknown; signal?: AbortSignal } = {}
): Promise<MailAnswer<T>> {
  let response: Response
  try {
    response = await tracedFetch(`${CORE}${path}`, {
      method: init.method ?? "GET",
      cache: "no-store",
      signal: init.signal,
      ...(init.body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(init.body),
          }),
    })
  } catch {
    return {
      ok: false,
      reason: init.signal?.aborted === true ? "aborted" : "unreachable",
    }
  }
  if (response.status === 401) return { ok: false, reason: "unauthenticated" }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    if (init.signal?.aborted === true) return { ok: false, reason: "aborted" }
    body = undefined
  }
  if (response.ok) {
    const parsed = validate(body)
    return parsed.ok
      ? { ok: true, value: parsed.value }
      : { ok: false, reason: "unreadable" }
  }
  const error = validateCoreApiError(body)
  if (!error.ok)
    return {
      ok: false,
      reason: response.status >= 500 ? "unreachable" : "unreadable",
    }
  const { code, live } = error.value.error
  return { ok: false, reason: code, ...(live === undefined ? {} : { live }) }
}

export function loadMail(
  filters: MailFilters,
  signal?: AbortSignal
): Promise<MailAnswer<CoreApiMailList>> {
  const query = filterParams(filters).toString()
  return call(
    `/mail${query === "" ? "" : `?${query}`}`,
    validateCoreApiMailList,
    {
      signal,
    }
  )
}

export function loadMailCount(
  signal?: AbortSignal
): Promise<MailAnswer<CoreApiMailCount>> {
  return call("/mail/count", validateCoreApiMailCount, { signal })
}

export function loadThread(
  doc: string,
  signal?: AbortSignal
): Promise<MailAnswer<CoreApiMailThread>> {
  return call(
    `/mail/thread?doc=${encodeURIComponent(doc)}`,
    validateCoreApiMailThread,
    { signal }
  )
}

export type PreparedReply = CoreApiPreparedReplies["replies"][number]

export async function loadPrepared(
  obligationId: number,
  signal?: AbortSignal
): Promise<MailAnswer<PreparedReply>> {
  const answer = await call(
    `/replies/prepared?ids=${obligationId}`,
    validateCoreApiPreparedReplies,
    { signal }
  )
  if (!answer.ok) return answer
  const reply = answer.value.replies.find(
    (r) => r.obligationId === obligationId
  )
  return reply === undefined
    ? { ok: false, reason: "not_found" }
    : { ok: true, value: reply }
}

/** Proposes the owner's text as one intent: a message to send, or a draft in the mailbox. */
export function proposeReply(
  request: Required<CoreApiReplyDraftRequest>
): Promise<MailAnswer<CoreApiReplyDraftResponse>> {
  return call("/replies/draft", validateCoreApiReplyDraftResponse, {
    method: "POST",
    body: request,
  })
}

async function moveObligation(
  id: number,
  action: "done" | "resolve" | "reopen",
  expected: CoreApiObligationState["status"]
): Promise<MailAnswer<CoreApiObligationState>> {
  const answer = await call(
    `/obligations/${id}/${action}`,
    validateCoreApiObligationState,
    { method: "POST" }
  )
  if (!answer.ok) return answer
  return answer.value.id === id && answer.value.status === expected
    ? answer
    : { ok: false, reason: "unreadable" }
}

/** What closing or reopening several obligations came to: the ids it changed, and the first failure. */
export interface Moved {
  changed: number[]
  failure: MailFailure | null
}

/**
 * Closes or reopens each obligation in turn. One that is already where it should be
 * (`invalid_transition`) is no failure, and is left out of `changed` so an Undo leaves it alone.
 */
export async function moveObligations(
  ids: readonly number[],
  action: "done" | "resolve" | "reopen"
): Promise<Moved> {
  const changed: number[] = []
  for (const id of ids) {
    const answer = await moveObligation(
      id,
      action,
      action === "reopen" ? "open" : "done"
    )
    if (answer.ok) changed.push(id)
    else if (answer.reason !== "invalid_transition")
      return { changed, failure: answer.reason }
  }
  return { changed, failure: null }
}

export function markSender(
  request: CoreApiMailSenderRequest
): Promise<MailAnswer<CoreApiMailSenderResponse>> {
  return call("/mail/senders", validateCoreApiMailSenderResponse, {
    method: "PUT",
    body: request,
  })
}

export function proposeArchive(
  request: CoreApiMailArchiveRequest
): Promise<MailAnswer<CoreApiMailArchiveResponse>> {
  return call("/mail/archive", validateCoreApiMailArchiveResponse, {
    method: "POST",
    body: request,
  })
}

/** The line for a change core did not make. Core's own message is for logs and is not shown. */
export function changeFailure(reason: MailFailure): string {
  switch (reason) {
    case "unreachable":
      return "Can't reach Eido. Try again."
    case "not_found":
      return "This is gone. Reload the page."
    case "forbidden":
      return "You do not have access to change mail."
    case "connector_paused":
      return "The connector is paused."
    case "gate_unavailable":
      return "Can't reach the gate. Try again."
    case "gate_refused":
      return "The gate did not take this. Nothing was changed."
    case "busy":
      return "Eido is busy. Try again in a moment."
    default:
      return "That did not work. Try again."
  }
}

/** The line for a reply core did not propose. */
export function replyFailure(reason: MailFailure): string {
  switch (reason) {
    case "unreachable":
      return "Can't reach Eido. Nothing was sent. Try again."
    case "gate_unavailable":
      return "Can't reach the gate. Nothing was sent. Try again."
    case "connector_paused":
      return "The connector is paused. Nothing was sent."
    case "busy":
    case "rate_limited":
      return "Too many replies this hour. Nothing was sent. Try again later."
    case "no_draft":
      return "The gate did not take this reply. Nothing was sent."
    case "draft_exists":
      return "This thread already has a reply in the Queue. Nothing new was sent."
    case "invalid_transition":
    case "not_found":
      return "This reply is no longer open. Reload the page."
    case "forbidden":
      return "You do not have access to send replies."
    default:
      return "That did not work. Nothing was sent. Try again."
  }
}
