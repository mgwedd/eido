import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiDocumentList,
  validateGateApiError,
  validateGateDecisionResult,
  validateGateIntentHistory,
  validateGatePendingIntentList,
  validateGatePrepareApproval,
  type CoreApiConfirmExtractionRequest,
  type GateDecisionRequest,
  type GateDecisionResult,
  type GateEditRequest,
  type GateIntentHistory,
  type GatePrepareApproval,
  type GateRejectReason,
} from "@eido/schemas"
import {
  confirmAnswer,
  stillAsShown,
  type ApprovalResult,
} from "@/lib/approval/sign"
import type { ConfirmFieldCardData } from "@/lib/queue/card"
import type { LapsedIntent } from "@/lib/queue/lapsed"
import type { PendingIntent } from "@/lib/today"

const APPROVALS_URL = "/api/gate/approvals"
const CORE_DOCUMENTS_URL = "/api/core/documents"

export type Loaded<T> =
  { ok: true; value: T } | { ok: false; status: number | "network" }

async function getJson<T>(
  url: string,
  validate: (
    input: unknown
  ) => { ok: true; value: T } | { ok: false; errors: unknown },
  signal?: AbortSignal
): Promise<Loaded<T>> {
  try {
    const response = await tracedFetch(url, { cache: "no-store", signal })
    if (!response.ok) return { ok: false, status: response.status }
    const parsed = validate(await response.json())
    return parsed.ok
      ? { ok: true, value: parsed.value }
      : { ok: false, status: 502 }
  } catch {
    return { ok: false, status: "network" }
  }
}

type QueueLoad = Loaded<PendingIntent[]> & {
  /** How many wait in all, when that is more than the gate lists. */
  total?: number
  /** What lapsed in the last few days, newest first. It does not wait and never counts. */
  lapsed?: LapsedIntent[]
}

async function readQueue(signal: AbortSignal): Promise<QueueLoad> {
  const result = await getJson(
    APPROVALS_URL,
    validateGatePendingIntentList,
    signal
  )
  if (!result.ok) return result
  const sorted = [...result.value.intents].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
  )
  const { total = 0, lapsed = [] } = result.value
  return {
    ok: true,
    value: sorted,
    ...(total > sorted.length ? { total } : {}),
    ...(lapsed.length > 0 ? { lapsed } : {}),
  }
}

/** A request out this long may never be answered, as when the Mac went to sleep. */
const LOST_MS = 5_000
/** A card that opens this soon after an answer shows that answer. */
const SAME_MOMENT_MS = 1_000

/** One request for the list. Its signal is aborted once its answer no longer counts. */
type QueueRead = {
  controller: AbortController
  begun: number
  answer: Promise<QueueLoad>
  /** When it was answered; never set for a failure, which nobody is handed later. */
  answered?: number
  /** Everyone who waits for the answer or shows it. */
  readers: Set<object>
}

let latest: QueueRead | undefined

/**
 * What was read of the list no longer counts: something in it was decided or proposed, or the
 * session is over. Whoever waits for an answer that is on its way gets a new one instead.
 */
export function forgetQueue(): void {
  latest?.controller.abort()
  latest = undefined
}

function beginRead(): QueueRead {
  forgetQueue()
  const controller = new AbortController()
  const read: QueueRead = {
    controller,
    begun: Date.now(),
    answer: readQueue(controller.signal).then((result) => {
      if (result.ok) read.answered = Date.now()
      else if (latest === read) latest = undefined
      return result
    }),
    readers: new Set(),
  }
  latest = read
  return read
}

/** The clock may have been set back, so the distance counts and not the sign. */
const within = (ms: number, since: number) => Math.abs(Date.now() - since) < ms

function currentRead(anew: boolean): QueueRead {
  const shared =
    latest !== undefined &&
    (latest.answered === undefined
      ? within(LOST_MS, latest.begun)
      : !anew && within(SAME_MOMENT_MS, latest.answered))
  return latest !== undefined && shared ? latest : beginRead()
}

/** Once nobody waits for it or shows it, a request is stopped and an answer is not kept. */
function leave(read: QueueRead | undefined, reader: object): void {
  if (read?.readers.delete(reader) !== true) return
  // One who asks again leaves first, so whether anybody is left shows only after that.
  queueMicrotask(() => {
    if (read.readers.size > 0) return
    read.controller.abort()
    if (latest === read) latest = undefined
  })
}

/**
 * The pending intents, oldest first. Everyone who asks in the same moment shares one request and
 * its answer, and nobody is handed an answer from before `forgetQueue`. `signal` is aborted when
 * the one who asked no longer waits for the answer or shows it. `anew` takes only an answer that
 * is still to come.
 */
export async function loadQueue(
  signal?: AbortSignal,
  { anew = false }: { anew?: boolean } = {}
): Promise<QueueLoad> {
  const reader = {}
  let read: QueueRead | undefined
  signal?.addEventListener("abort", () => leave(read, reader), { once: true })
  while (signal?.aborted !== true) {
    read = currentRead(anew)
    read.readers.add(reader)
    const result = await read.answer
    if (read.controller.signal.aborted) continue
    if (signal === undefined) leave(read, reader)
    return result
  }
  return { ok: false, status: "network" }
}

export function loadHistory(
  intentId: string,
  signal?: AbortSignal
): Promise<Loaded<GateIntentHistory>> {
  return getJson(
    `${APPROVALS_URL}/${encodeURIComponent(intentId)}/history`,
    validateGateIntentHistory,
    signal
  )
}

/**
 * The names of the documents an intent was built from, read from core by id. Core lists only live
 * documents, so an id with no live document is left out; a stored title of null becomes "Untitled".
 */
export async function loadSourceNames(
  documentIds: readonly string[],
  signal?: AbortSignal
): Promise<Loaded<string[]>> {
  const result = await getJson(
    `${CORE_DOCUMENTS_URL}?ids=${documentIds.map(encodeURIComponent).join(",")}&limit=200`,
    validateCoreApiDocumentList,
    signal
  )
  if (!result.ok) return result
  return {
    ok: true,
    value: result.value.documents.map((d) => d.name ?? "Untitled"),
  }
}

/** The gate's word that a proposal's time was up, or undefined when it refused for another reason. */
async function lapseIn(
  response: Response
): Promise<{ code: "lapsed"; message: string } | undefined> {
  const refusal = validateGateApiError(
    await response.json().catch(() => undefined)
  )
  return refusal.ok && refusal.value.code === "lapsed"
    ? { code: "lapsed", message: refusal.value.message }
    : undefined
}

/** Rejects an intent; the reason is optional and feeds the evals. */
export async function rejectIntent(
  intentId: string,
  reasonCode?: GateRejectReason
): Promise<ApprovalResult<GateDecisionResult>> {
  const body: GateDecisionRequest = {
    intentId,
    decision: "rejected",
    ...(reasonCode ? { reasonCode } : {}),
  }
  try {
    const response = await tracedFetch(
      `${APPROVALS_URL}/${encodeURIComponent(intentId)}/decision`,
      {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }
    )
    if (response.status === 409)
      return {
        ok: false,
        error: (await lapseIn(response)) ?? {
          code: "already_decided",
          message: "Already decided.",
        },
      }
    if (response.status === 401)
      return {
        ok: false,
        error: { code: "unauthenticated", message: "Your session ended." },
      }
    if (!response.ok)
      return {
        ok: false,
        error: {
          code: "invalid_response",
          message: `eido could not do this (${String(response.status)}).`,
        },
      }
    const parsed = validateGateDecisionResult(await response.json())
    return parsed.ok
      ? { ok: true, value: parsed.value }
      : {
          ok: false,
          error: {
            code: "invalid_response",
            message: "eido’s answer could not be read.",
          },
        }
  } catch {
    return {
      ok: false,
      error: { code: "network", message: "No connection to your Mac." },
    }
  }
}

/** Why the gate refused an edit; `other` covers a failure that is not a refusal. */
export type EditFailure = {
  code:
    | "tier_changed"
    | "forbidden"
    | "invalid_request"
    | "already_decided"
    | "lapsed"
    | "not_found"
    | "unauthenticated"
    | "network"
    | "other"
  message: string
}

/**
 * Sends an edited intent to the gate, unsigned. The gate rejects the original, creates the new
 * pending intent and answers with it prepared for approval; the caller signs that with the
 * passkey. The edit approves nothing by itself.
 */
export async function editIntent(
  intentId: string,
  intent: GateEditRequest["intent"]
): Promise<
  { ok: true; value: GatePrepareApproval } | { ok: false; error: EditFailure }
> {
  const body: GateEditRequest = { intent }
  let response: Response
  try {
    response = await tracedFetch(
      `${APPROVALS_URL}/${encodeURIComponent(intentId)}/edit`,
      {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }
    )
  } catch {
    return {
      ok: false,
      error: { code: "network", message: "No connection to your Mac." },
    }
  }
  const other = (message: string) => ({
    ok: false as const,
    error: { code: "other" as const, message },
  })
  try {
    const json: unknown = await response.json()
    if (!response.ok) {
      const refusal = validateGateApiError(json)
      if (
        refusal.ok &&
        (refusal.value.code === "tier_changed" ||
          refusal.value.code === "forbidden" ||
          refusal.value.code === "invalid_request" ||
          refusal.value.code === "already_decided" ||
          refusal.value.code === "lapsed" ||
          refusal.value.code === "not_found" ||
          refusal.value.code === "unauthenticated")
      )
        return {
          ok: false,
          error: { code: refusal.value.code, message: refusal.value.message },
        }
      return other(`eido could not do this (${String(response.status)}).`)
    }
    const parsed = validateGatePrepareApproval(json)
    return parsed.ok
      ? { ok: true, value: parsed.value }
      : other("eido’s answer could not be read.")
  } catch {
    return other(`eido could not do this (${String(response.status)}).`)
  }
}

/**
 * Keeps the owner's answer about a field eido read. Core keeps it as a fact and then the gate closes
 * the question, so the gate is asked first whether the question is still the one on screen. Core
 * refuses when it holds another value by now, unless `correction` takes its place.
 */
export async function confirmFieldIntent(
  shown: GatePrepareApproval,
  { extractionId, field, value }: ConfirmFieldCardData,
  correction?: string
): Promise<ApprovalResult<GateDecisionResult>> {
  const held = await stillAsShown(shown)
  if (!held.ok) return held
  try {
    const coreRes = await tracedFetch(
      `/api/core/extractions/${encodeURIComponent(extractionId)}/confirm`,
      {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          field,
          ...(correction === undefined
            ? { shown: value }
            : { value: correction }),
        } satisfies CoreApiConfirmExtractionRequest),
      }
    )
    if (!coreRes.ok) {
      let message = `eido could not save this (${String(coreRes.status)}).`
      try {
        const errJson = (await coreRes.json()) as {
          error?: { message?: string }
        }
        if (errJson.error?.message) message = errJson.error.message
      } catch {}
      return { ok: false, error: { code: "invalid_response", message } }
    }
  } catch {
    return {
      ok: false,
      error: { code: "network", message: "No connection to your Mac." },
    }
  }
  const closed = await confirmAnswer(shown)
  // Core has the value already, so a question that lapsed meanwhile is answered all the same.
  return !closed.ok && closed.error.code === "lapsed"
    ? { ok: true, value: { intentId: shown.intentId, state: "rejected" } }
    : closed
}
