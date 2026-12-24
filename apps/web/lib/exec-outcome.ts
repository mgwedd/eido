import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateGateApiError,
  validateGateNotRunList,
  validateGateRetryResult,
  type GateDecisionResult,
  type GateNotRunList,
  type GateRetryResult,
} from "@eido/schemas"
import { read, type Failure } from "@/lib/activity"

/** How an approved write ended, with the meanings the gate gives it (GateDecisionResult.execution). */
export type ExecutionOutcome = GateRetryResult["execution"]

/** The outcomes that mean the write did not complete. `executed` is the only one that did. */
export type NotRun = Exclude<ExecutionOutcome, "executed">

/** The gate's route that runs an approved write again, with no new approval. */
export const retryUrl = (intentId: string) =>
  `/api/gate/executions/${encodeURIComponent(intentId)}/retry`

/** The gate's read route listing the approved writes whose latest execution did not complete. */
const NOT_RUN_URL = "/api/gate/executions/not-run"

/** One approved write that did not run, as the gate lists it. */
export type NotRunItem = GateNotRunList["items"][number]

export type NotRunLoad = { status: "ready"; items: NotRunItem[] } | Failure

/** Reads the list: the gate applies the outcome rules, so nothing is derived here. */
export async function loadNotRun(signal: AbortSignal): Promise<NotRunLoad> {
  const result = await read(NOT_RUN_URL, signal, validateGateNotRunList)
  return result.status === "ready"
    ? { status: "ready", items: result.value.items }
    : result
}

/** One line per outcome, saying plainly whether anything was sent. */
export const OUTCOME_TEXT: Readonly<Record<NotRun, string>> = {
  refused: "The gate refused it. Nothing was sent.",
  failed: "It failed before reaching the service. Nothing was created.",
  unknown:
    "Eido can't tell whether this went through. Check the service it was sent to. Eido won't send it again.",
}

export const OUTCOME_LABEL: Readonly<Record<NotRun, string>> = {
  refused: "Refused",
  failed: "Failed",
  unknown: "Unknown",
}

/**
 * The badge and line for one listed write. `not_started` is an approval the gate never got to run
 * (it stopped partway through a batch): it can be retried, but nothing refused it.
 */
export function notRunCopy(
  outcome: NotRun,
  code?: string
): { label: string; text: string } {
  return code === "not_started"
    ? {
        label: "Not run",
        text: "Approved, but it never ran. Nothing was sent.",
      }
    : { label: OUTCOME_LABEL[outcome], text: OUTCOME_TEXT[outcome] }
}

/** The Queue banner after approving, by what the decision reply said happened. */
const QUEUE_BANNER: Readonly<Record<NotRun, string>> = {
  refused: "Approved, but the gate refused it. Nothing was sent.",
  failed: "Approved, but it failed. Nothing was sent.",
  unknown: "Approved, but Eido can't tell whether it went through.",
}

/** The banner for a decision reply, or null when the write ran or the reply says nothing about it. */
export function queueBanner(
  execution: GateDecisionResult["execution"]
): { outcome: NotRun; text: string } | null {
  if (execution === undefined || execution === "executed") return null
  return { outcome: execution, text: QUEUE_BANNER[execution] }
}

/** Why a retry did not produce an outcome. */
export type RetryFailure =
  "unreachable" | "not_retryable" | "asks_now" | "error"

export const RETRY_FAILURE_TEXT: Readonly<Record<RetryFailure, string>> = {
  unreachable: "Can't reach the gate. Nothing was retried.",
  not_retryable: "Not retried. It is no longer waiting to run.",
  asks_now:
    "Not retried. Your permissions no longer let this run without asking. Ask for it again, then approve it.",
  error: "The gate could not run the retry. Reload to see where it stands.",
}

export const SENT_TEXT = "Sent. Moved to Done."

export type RetryOutcome =
  | { status: "answered"; execution: ExecutionOutcome }
  | { status: "unauthenticated" }
  | { status: "failed"; reason: RetryFailure }

/**
 * POSTs the empty retry request for one intent. Only a 200 whose body is a GateRetryResult for
 * this id is an answer; a 409 means the intent is not an approved write waiting to run (or it is
 * running now), or with `tier_changed` that the owner's permissions now ask first; a TypeError is
 * fetch's network failure.
 */
export async function requestRetry(intentId: string): Promise<RetryOutcome> {
  let response: Response
  try {
    response = await tracedFetch(retryUrl(intentId), {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
  } catch (error) {
    return {
      status: "failed",
      reason: error instanceof TypeError ? "unreachable" : "error",
    }
  }
  if (response.status === 401) return { status: "unauthenticated" }
  if (response.status === 409) {
    const refusal = validateGateApiError(
      await response.json().catch(() => undefined)
    )
    return {
      status: "failed",
      reason:
        refusal.ok && refusal.value.code === "tier_changed"
          ? "asks_now"
          : "not_retryable",
    }
  }
  if (!response.ok) return { status: "failed", reason: "error" }
  try {
    const parsed = validateGateRetryResult(await response.json())
    return parsed.ok && parsed.value.id === intentId
      ? { status: "answered", execution: parsed.value.execution }
      : { status: "failed", reason: "error" }
  } catch {
    return { status: "failed", reason: "error" }
  }
}
