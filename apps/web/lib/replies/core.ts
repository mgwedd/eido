import {
  validateCoreApiError,
  validateCoreApiMailArchiveResponse,
  validateCoreApiMailList,
  validateCoreApiMailSenderResponse,
  validateCoreApiMailThread,
  validateCoreApiPreparedReplies,
  validateCoreApiReplyDraftResponse,
  validateCoreApiTextsClearResponse,
  validateCoreApiTextsWaiting,
  type CoreApiError,
  type CoreApiMailArchiveRequest,
  type CoreApiMailArchiveResponse,
  type CoreApiMailList,
  type CoreApiMailLiveIntent,
  type CoreApiMailSenderRequest,
  type CoreApiMailSenderResponse,
  type CoreApiMailThread,
  type CoreApiPreparedReplies,
  type CoreApiReplyDraftRequest,
  type CoreApiReplyDraftResponse,
  type CoreApiTextsClearRequest,
  type CoreApiTextsClearResponse,
  type CoreApiTextsWaiting,
} from "@eido/schemas"
import { tracedFetch } from "@/lib/traced-fetch"

/**
 * Why a call has no answer: core's own code, or one raised here. `unreachable` is a failed request
 * and a server error that is not core's, which the proxy gives when core is down.
 */
export type Refusal =
  CoreApiError["error"]["code"] | "unreachable" | "unreadable"

export type Answer<T> =
  | { ok: true; value: T }
  /** `live` is what the gate already holds for the conversation, when that is why. */
  | { ok: false; reason: Refusal; live?: CoreApiMailLiveIntent }

type Validate<T> = (
  input: unknown
) => { ok: true; value: T } | { ok: false; errors: unknown }

/** Asks core, and says why when there is no answer. */
export async function call<T>(
  path: string,
  validate: Validate<T>,
  init: { method?: string; body?: unknown; signal?: AbortSignal } = {}
): Promise<Answer<T>> {
  let response: Response
  try {
    response = await tracedFetch(`/api/core${path}`, {
      method: init.method ?? "GET",
      cache: "no-store",
      ...(init.signal === undefined ? {} : { signal: init.signal }),
      ...(init.body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(init.body),
          }),
    })
  } catch {
    return { ok: false, reason: "unreachable" }
  }
  if (response.status === 401) return { ok: false, reason: "unauthenticated" }
  const body: unknown = await response.json().catch(() => undefined)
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

/** What the list is narrowed to. All of them together. */
export interface MailFilters {
  q: string
  /** A mailbox id, or "" for all. */
  account: string
  unread: boolean
  texts: boolean
  attachment: boolean
}

export const NO_FILTERS: MailFilters = {
  q: "",
  account: "",
  unread: false,
  texts: false,
  attachment: false,
}

function mailQuery(filters: MailFilters): string {
  const query = new URLSearchParams()
  if (filters.q !== "") query.set("q", filters.q)
  if (filters.account !== "") query.set("account", filters.account)
  for (const flag of ["unread", "texts", "attachment"] as const)
    if (filters[flag]) query.set(flag, "1")
  return query.size === 0 ? "" : `?${query.toString()}`
}

export const isFiltered = (filters: MailFilters): boolean =>
  mailQuery(filters) !== ""

export const loadMail = (
  filters: MailFilters,
  signal: AbortSignal
): Promise<Answer<CoreApiMailList>> =>
  call(`/mail${mailQuery(filters)}`, validateCoreApiMailList, { signal })

export type PreparedReply = CoreApiPreparedReplies["replies"][number]

/**
 * Where the words of a conversation come from and where the owner's go. Mail and texts are the same
 * here: core tells them apart by the reply that is owed.
 */
export interface ReplySource {
  /** The messages of the conversation one of them (`doc`) belongs to. */
  conversation: (
    doc: string,
    signal: AbortSignal
  ) => Promise<Answer<CoreApiMailThread>>
  /** The prepared texts for an owed reply. */
  prepared: (
    obligationId: number,
    signal: AbortSignal
  ) => Promise<Answer<PreparedReply>>
  /**
   * Proposes the owner's text to the gate, to be sent or kept as a draft in the mailbox. Without a
   * `body`, eido writes the draft.
   */
  propose: (
    request: CoreApiReplyDraftRequest
  ) => Promise<Answer<CoreApiReplyDraftResponse>>
}

export const replySource: ReplySource = {
  conversation: (doc, signal) =>
    call(
      `/mail/thread?doc=${encodeURIComponent(doc)}`,
      validateCoreApiMailThread,
      { signal }
    ),
  prepared: async (obligationId, signal) => {
    const answer = await call(
      `/replies/prepared?ids=${String(obligationId)}`,
      validateCoreApiPreparedReplies,
      { signal }
    )
    if (!answer.ok) return answer
    const reply = answer.value.replies.find(
      (entry) => entry.obligationId === obligationId
    )
    return reply === undefined
      ? { ok: false, reason: "not_found" }
      : { ok: true, value: reply }
  },
  propose: (request) =>
    call("/replies/draft", validateCoreApiReplyDraftResponse, {
      method: "POST",
      body: request,
    }),
}

/** The text conversations that wait for the owner, also those that ask nothing. */
export const loadWaitingTexts = (
  signal: AbortSignal
): Promise<Answer<CoreApiTextsWaiting>> =>
  call("/texts/waiting", validateCoreApiTextsWaiting, { signal })

/** Sorts text conversations in eido, or takes that back. Nothing in Messages changes. */
export const clearTexts = (
  request: CoreApiTextsClearRequest
): Promise<Answer<CoreApiTextsClearResponse>> =>
  call("/texts/clear", validateCoreApiTextsClearResponse, {
    method: "POST",
    body: request,
  })

/** Marks a sender as not important, or takes the mark off. */
export const markSender = (
  request: CoreApiMailSenderRequest
): Promise<Answer<CoreApiMailSenderResponse>> =>
  call("/mail/senders", validateCoreApiMailSenderResponse, {
    method: "PUT",
    body: request,
  })

/** Proposes one archive of the sender's newest inbox mail. Core names the messages. */
export const proposeArchive = (
  request: CoreApiMailArchiveRequest
): Promise<Answer<CoreApiMailArchiveResponse>> =>
  call("/mail/archive", validateCoreApiMailArchiveResponse, {
    method: "POST",
    body: request,
  })

/** What a refused step would have done. Sending and archiving also need the owner's signature. */
type Undone = "sent" | "archived" | "moved" | "saved" | "changed" | "cleared"

/** The line for something core or the gate did not take. */
export function refusalText(reason: Refusal, undone: Undone): string {
  const nothing = `Nothing was ${undone}.`
  switch (reason) {
    case "unreachable":
    case "unreadable":
    case "unconfirmed":
      // The answer may have been lost on its way, so only what needs a signature surely did not run.
      return undone === "sent" || undone === "archived"
        ? `Can't reach eido. ${nothing} Try again.`
        : "Can't reach eido. Try again."
    case "gate_unavailable":
      return `eido does not answer. ${nothing} Try again.`
    case "gate_refused":
    case "no_draft":
      return `eido did not accept this. ${nothing}`
    case "connector_paused":
      return `This account is paused. ${nothing}`
    case "busy":
    case "rate_limited":
      return `Too many at once. ${nothing} Try again later.`
    case "not_found":
    case "invalid_transition":
      return `This is no longer open. ${nothing}`
    case "forbidden":
      return `You do not have access to this. ${nothing}`
    default:
      return `That did not work. ${nothing}`
  }
}
