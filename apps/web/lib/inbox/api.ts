// Every request the inbox card makes: the sorted inbox from core, the batches from the gate.
import {
  validateCoreApiCatchUp,
  validateCoreApiCatchUpClearResponse,
  validateCoreApiCatchUpMessages,
  validateCoreApiError,
  validateGateMailSortIds,
  validateGateMailSortSenders,
  validateGateMailSortStatus,
  type CoreApiCatchUp,
  type CoreApiCatchUpClearRequest,
  type CoreApiCatchUpClearResponse,
  type CoreApiCatchUpMessages,
  type CoreApiCatchUpUpdate,
  type CoreApiError,
  type GateMailSortSenders,
  type GateMailSortStatus,
  type GateMailSortUndoRequest,
} from "@eido/schemas"
import { prepareBatch, signBatch } from "@/lib/approval/batch"
import { signApproval } from "@/lib/approval/sign"
import {
  describes,
  namesSenders,
  sortApproval,
  type SortApproval,
} from "@/lib/inbox/approval"
import { tracedFetch } from "@/lib/traced-fetch"

const CATCH_UP_URL = "/api/core/catch-up"
const SORTS_URL = "/api/gate/mail/sort"
const sortUrl = (intentId: string) =>
  `${SORTS_URL}/${encodeURIComponent(intentId)}`

export type Failure =
  | { ok: false; reason: "signed_out" | "offline" | "unreadable" }
  | {
      ok: false
      reason: "refused"
      status: number
      code?: CoreApiError["error"]["code"]
    }
export type Result<T> = { ok: true; value: T } | Failure

type Validator<T> = (
  body: unknown
) => { ok: true; value: T } | { ok: false; errors: unknown }

async function send(
  url: string,
  init: { method: string; body?: unknown; signal?: AbortSignal }
): Promise<{ ok: true; response: Response } | Failure> {
  let response: Response
  try {
    response = await tracedFetch(url, {
      method: init.method,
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
    return { ok: false, reason: "offline" }
  }
  if (response.status === 401) return { ok: false, reason: "signed_out" }
  if (response.ok) return { ok: true, response }
  const { status } = response
  try {
    const error = validateCoreApiError(await response.json())
    if (error.ok)
      return {
        ok: false,
        reason: "refused",
        status,
        code: error.value.error.code,
      }
  } catch {
    // Not core's own error body: the status says what there is to say.
  }
  return { ok: false, reason: "refused", status }
}

async function read<T>(
  url: string,
  init: { method: string; body?: unknown; signal?: AbortSignal },
  validate: Validator<T>
): Promise<Result<T>> {
  const sent = await send(url, init)
  if (!sent.ok) return sent
  try {
    const parsed = validate(await sent.response.json())
    return parsed.ok
      ? { ok: true, value: parsed.value }
      : { ok: false, reason: "unreadable" }
  } catch {
    return { ok: false, reason: "unreadable" }
  }
}

/** For a request whose answer is only that it was taken: what it changed is read again after it. */
async function tell(url: string, method: string, body: unknown) {
  const sent = await send(url, { method, body })
  return sent.ok ? ({ ok: true, value: undefined } as const) : sent
}

export const loadCatchUp = (
  signal?: AbortSignal
): Promise<Result<CoreApiCatchUp>> =>
  read(CATCH_UP_URL, { method: "GET", signal }, validateCoreApiCatchUp)

/** Asks core to read the inbox again. */
export const readInbox = (): Promise<Result<undefined>> =>
  tell(`${CATCH_UP_URL}/read`, "POST", {})

export const saveUpdate = (
  update: CoreApiCatchUpUpdate
): Promise<Result<undefined>> => tell(CATCH_UP_URL, "PUT", update)

/** A group's senders, or with `sender` the messages from it, a hundred at a time. */
export function loadGroup(
  id: string,
  { sender, offset }: { sender?: string; offset?: number },
  signal?: AbortSignal
): Promise<Result<CoreApiCatchUpMessages>> {
  const query = new URLSearchParams()
  if (sender !== undefined) query.set("sender", sender)
  if (offset !== undefined && offset > 0) query.set("offset", String(offset))
  const search = query.toString()
  return read(
    `${CATCH_UP_URL}/groups/${encodeURIComponent(id)}${search ? `?${search}` : ""}`,
    { method: "GET", signal },
    validateCoreApiCatchUpMessages
  )
}

/** Has core propose one approval per account for the groups as shown. Nothing is approved by it. */
export const requestClear = (
  body: CoreApiCatchUpClearRequest
): Promise<Result<CoreApiCatchUpClearResponse>> =>
  read(
    `${CATCH_UP_URL}/clear`,
    { method: "POST", body },
    validateCoreApiCatchUpClearResponse
  )

/** The batches there are, newest first after those that are not over. Only the gate knows them all. */
export async function loadSortIds(
  signal?: AbortSignal
): Promise<Result<string[]>> {
  const result = await read(
    SORTS_URL,
    { method: "GET", signal },
    validateGateMailSortIds
  )
  return result.ok ? { ok: true, value: result.value.intentIds } : result
}

export async function loadSort(
  intentId: string,
  signal?: AbortSignal
): Promise<Result<GateMailSortStatus>> {
  const result = await read(
    sortUrl(intentId),
    { method: "GET", signal },
    validateGateMailSortStatus
  )
  return result.ok && result.value.intentId !== intentId
    ? { ok: false, reason: "unreadable" }
    : result
}

/** Who the mail of the group at this place is from, in the list that is signed, by the page. */
export const loadSortSenders = (
  intentId: string,
  group: number,
  offset: number,
  signal?: AbortSignal
): Promise<Result<GateMailSortSenders>> =>
  read(
    `${sortUrl(intentId)}/senders?group=${String(group)}&offset=${String(offset)}`,
    { method: "GET", signal },
    validateGateMailSortSenders
  )

export const stopSort = (intentId: string): Promise<Result<undefined>> =>
  tell(`${sortUrl(intentId)}/stop`, "POST", {})

/** Undoes the whole batch, or the group at this place in it. */
export const undoSort = (
  intentId: string,
  group?: number
): Promise<Result<undefined>> =>
  tell(`${sortUrl(intentId)}/undo`, "POST", {
    ...(group === undefined ? {} : { group }),
  } satisfies GateMailSortUndoRequest)

export type Signed =
  | { status: "signed" }
  /** The passkey prompt ended without a signature. */
  | { status: "cancelled" }
  | { status: "signed_out" }
  /** Over already, decided here or on another device or its time up: its state says how. */
  | { status: "decided" }
  /** What the gate holds is not what `covers` allows. No prompt was shown. */
  | { status: "mismatch" }
  /** The gate warns of something in it that this card does not show. No prompt was shown. */
  | { status: "warned" }
  /** The gate did not say who the mail is from. No prompt was shown. */
  | { status: "unlisted"; approvals: SortApproval[] }
  /** The gate could not be asked before the prompt, so nothing was signed. */
  | { status: "offline" }
  | { status: "refused" }
  /** The owner's access rules changed since it was asked, and it is over. */
  | { status: "closed" }
  /** Signed and sent, and no readable answer came: it may or may not be approved. */
  | { status: "unconfirmed" }

/**
 * Signs the given approvals with one passkey prompt. Each payload is fetched and hashed again
 * first, and `covers` sees what they say. Then `show` gets them with what the gate read from the
 * lists they sign, which is where the senders are from, and only then the prompt goes up: what is
 * signed is what is on screen.
 */
export async function signSort(
  intentIds: readonly string[],
  covers: (approvals: readonly SortApproval[]) => boolean,
  show: (approvals: SortApproval[], lists: GateMailSortStatus[]) => void
): Promise<Signed> {
  const [prepared, answers] = await Promise.all([
    prepareBatch(intentIds),
    Promise.all(intentIds.map((intentId) => loadSort(intentId))),
  ])
  if (!prepared.ok) {
    switch (prepared.error.code) {
      case "unauthenticated":
        return { status: "signed_out" }
      case "already_decided":
      case "lapsed":
      case "not_found":
        return { status: "decided" }
      case "payload_changed":
        return { status: "mismatch" }
      case "network":
      case "invalid_response":
        return { status: "offline" }
      default:
        return { status: "refused" }
    }
  }
  const approvals = prepared.items.map(sortApproval)
  if (!approvals.every((a) => a !== undefined) || !covers(approvals))
    return { status: "mismatch" }
  if (
    prepared.items.some(
      ({ injection, rationale, warnings }) =>
        injection !== undefined ||
        rationale !== undefined ||
        warnings !== undefined
    )
  )
    return { status: "warned" }
  if (answers.some((list) => !list.ok && list.reason === "signed_out"))
    return { status: "signed_out" }
  const lists = answers.flatMap((list) =>
    list.ok && namesSenders(list.value) ? [list.value] : []
  )
  if (lists.length < answers.length) return { status: "unlisted", approvals }
  if (
    !approvals.every((approval, index) => {
      const list = lists[index]
      return list !== undefined && describes(list, approval)
    })
  )
    return { status: "mismatch" }
  show(approvals, lists)

  const [only, ...more] = prepared.items
  // One approval has a challenge of its own; the gate takes a batch from two.
  if (only !== undefined && more.length === 0) {
    const result = await signApproval(only)
    // Refused after the signature: nothing ran, so the batch must not read as under way.
    if (result.ok)
      return {
        status: result.value.execution === "refused" ? "refused" : "signed",
      }
    switch (result.error.code) {
      case "cancelled":
        return { status: "cancelled" }
      case "unauthenticated":
        return { status: "signed_out" }
      case "already_decided":
      case "lapsed":
        return { status: "decided" }
      case "forbidden":
        return { status: "closed" }
      case "payload_changed":
        return { status: "mismatch" }
      case "network":
      case "invalid_response":
        return { status: "unconfirmed" }
      default:
        return { status: "refused" }
    }
  }
  const outcome = await signBatch(prepared.items)
  switch (outcome.status) {
    case "approved":
      return {
        status: outcome.result.items.some(
          ({ execution }) => execution === "refused"
        )
          ? "refused"
          : "signed",
      }
    case "unauthenticated":
      return { status: "signed_out" }
    case "payload_changed":
      return { status: "mismatch" }
    case "refused":
      return {
        status: outcome.reason === "not_pending" ? "decided" : "refused",
      }
    default:
      return { status: outcome.status }
  }
}
