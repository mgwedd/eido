import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateGateApiError,
  validateGateNotRunList,
  validateGateResolveResult,
  validateGateRetryResult,
  type GateDecisionResult,
  type GateNotRunList,
  type GateRetryResult,
} from "@eido/schemas"
import { read, type Failure } from "@/lib/activity"

/** How an approved write ended, with the meanings the gate gives it (GateDecisionResult.execution). */
export type ExecutionOutcome = GateRetryResult["execution"]

/** The outcomes that mean the write did not complete. `running` may still. */
export type NotRun = Exclude<ExecutionOutcome, "executed" | "running">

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

/** How long a write that did not go through asks for the owner on Today, after its last try. */
const NEEDS_OWNER_MS = 7 * 24 * 60 * 60 * 1000

/**
 * The writes that still need the owner: one whose outcome only they can say, until they say it, and
 * any other for a week after its last try. A failed write has no button that ends it, so time does;
 * Activity keeps listing it.
 */
export function needsOwner(
  items: readonly NotRunItem[],
  now: Date
): NotRunItem[] {
  return items.filter(
    (item) =>
      canSettle(item) || now.getTime() - Date.parse(item.at) < NEEDS_OWNER_MS
  )
}

/** Whether the owner can say if it happened. The gate closed `changed_during_execution` itself. */
export function canSettle(
  item: Pick<NotRunItem, "outcome"> & { code?: string }
) {
  return item.outcome === "unknown" && item.code !== "changed_during_execution"
}

/** Today's one line for them: what happened, and what it asks for when it is an answer. */
export function notRunSummary(items: readonly NotRunItem[]): {
  title: string
  detail: string
} {
  const count = items.length
  const unknown = items.filter((item) => item.outcome === "unknown").length
  const answers = items.filter(canSettle).length
  const changes = count === 1 ? "1 change" : `${count} changes`
  return {
    title:
      unknown === count
        ? `${changes} may not have gone through`
        : `${changes} did not go through`,
    detail:
      answers === 0
        ? "See why, and what to do"
        : answers === count
          ? "Say whether it happened"
          : `See why. ${answers} ${answers === 1 ? "needs" : "need"} your answer`,
  }
}

/** The "Did not run" section of Activity. */
export const NOT_RUN_ANCHOR = "did-not-run"

/** One line per outcome where the reply gives no reason; the Activity list says more (`not-run-copy.ts`). */
export const OUTCOME_TEXT: Readonly<Record<NotRun, string>> = {
  refused: "The gate refused it. Nothing was sent.",
  failed: "It did not go through. Activity says why and what to do.",
  unknown:
    "Eido can't tell whether this went through. Check the service it was sent to. Eido won't send it again.",
}

export const OUTCOME_LABEL: Readonly<Record<NotRun, string>> = {
  refused: "Refused",
  failed: "Failed",
  unknown: "Unknown",
}

/** The Queue banner after approving, by what the decision reply said happened. */
const QUEUE_BANNER: Readonly<Record<NotRun, string>> = {
  refused: "Approved, but the gate refused it. Nothing was sent.",
  failed: "Approved, but it did not go through.",
  unknown: "Approved, but Eido can't tell whether it went through.",
}

/** Whether the kind sends an email, whose Sent folder says if an unknown outcome went out. */
export const sendsEmail = (kind: string): boolean =>
  kind === "email.send" || kind === "email.reply" || kind === "email.forward"

/** The banner for a decision reply, or null when the write ran, still runs, or the reply says nothing about it. */
export function queueBanner(
  execution: GateDecisionResult["execution"],
  kind: string
): { outcome: NotRun; text: string } | null {
  if (
    execution === undefined ||
    execution === "executed" ||
    execution === "running"
  )
    return null
  return {
    outcome: execution,
    text:
      execution === "unknown" && sendsEmail(kind)
        ? "Approved, but Eido can't tell whether the email was sent. Look in Sent before you try again."
        : QUEUE_BANNER[execution],
  }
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

/** A long write, such as clearing an inbox, goes on after the reply. */
export const RUNNING_TEXT = "Approved. It is running now."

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

/** The gate's route that records whether a write with an unknown outcome happened. */
export const resolveUrl = (intentId: string) =>
  `/api/gate/executions/${encodeURIComponent(intentId)}/resolve`

/**
 * What became of the owner's answer. `not_unknown` is the gate saying there is nothing to answer;
 * `lost` is no usable reply, so the answer may or may not be recorded and the list has to be read.
 */
export type ResolveOutcome =
  | { status: "saved" }
  | { status: "unauthenticated" }
  | { status: "not_unknown" }
  | { status: "lost" }

/** POSTs the owner's answer for one intent. It sends nothing to the service and runs nothing again. */
export async function requestResolve(
  intentId: string,
  happened: boolean
): Promise<ResolveOutcome> {
  try {
    const response = await tracedFetch(resolveUrl(intentId), {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ happened }),
    })
    if (response.status === 401) return { status: "unauthenticated" }
    if (response.status === 409) return { status: "not_unknown" }
    if (!response.ok) return { status: "lost" }
    const parsed = validateGateResolveResult(await response.json())
    return parsed.ok && parsed.value.id === intentId
      ? { status: "saved" }
      : { status: "lost" }
  } catch {
    return { status: "lost" }
  }
}

/** The line that replaces a settled row. */
export const SETTLED_TEXT = {
  happened: "Saved as done.",
  notHappened: "Saved as not done. Ask for it again if you still want it.",
  already: "That one is settled now.",
} as const

/** Why an answer is still open, by what re-reading the list showed. */
export type SettleFailure = "not_saved" | "not_unknown" | "unseen"

export const SETTLE_FAILURE_TEXT: Readonly<Record<SettleFailure, string>> = {
  not_saved: "Your answer was not saved. Try again.",
  not_unknown: "It may still be running. Try again in a minute.",
  unseen:
    "Can't reach Eido, so your answer may not be saved. Try again when you're back online.",
}

export type SettleResult =
  { settled: true; notice: string } | { settled: false; reason: SettleFailure }

/**
 * What to show for an answer. `listed` is whether the list, read again after it, still holds the
 * row, and null when that read failed too. Without a clear reply the list decides: a row that has
 * left it was settled, by this answer or an earlier one.
 */
export function settleResult(
  outcome: Exclude<ResolveOutcome["status"], "unauthenticated">,
  happened: boolean,
  listed: boolean | null
): SettleResult {
  if (outcome === "saved")
    return {
      settled: true,
      notice: happened ? SETTLED_TEXT.happened : SETTLED_TEXT.notHappened,
    }
  if (listed === false) return { settled: true, notice: SETTLED_TEXT.already }
  if (outcome === "not_unknown")
    return { settled: false, reason: "not_unknown" }
  return { settled: false, reason: listed === null ? "unseen" : "not_saved" }
}
