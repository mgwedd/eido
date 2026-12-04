import {
  validateGateRetryResult,
  type GateDecisionResult,
  type GateRetryResult,
} from "@eido/schemas"
import { intentIdOf, type AuditEntry, type HistoryEntry } from "@/lib/activity"

/** How an approved write ended, with the meanings the gate gives it (GateDecisionResult.execution). */
export type ExecutionOutcome = GateRetryResult["execution"]

/** The outcomes that mean the write did not complete. `executed` is the only one that did. */
export type NotRun = Exclude<ExecutionOutcome, "executed">

/** The gate's route that runs an approved write again, with no new approval. */
export const retryUrl = (intentId: string) =>
  `/api/gate/executions/${encodeURIComponent(intentId)}/retry`

type ExecuteRow =
  | { result: "executed" }
  | { result: "refused" | "failed" | "unknown"; code: string }

/**
 * Reads one audit action as an execution result, or null for any other row. The executor writes
 * `execute` on success, `execute.refused.<code>`, `execute.failed.<code>`, `execute.outcome_unknown`
 * and `alert.hash_mismatch` (a stored intent that changed before it ran). Undo rows are
 * `undo.*`, a different write, and are not read here.
 */
function executeRow(action: string): ExecuteRow | null {
  if (action === "execute") return { result: "executed" }
  if (action === "execute.outcome_unknown")
    return { result: "unknown", code: "outcome_unknown" }
  if (action === "alert.hash_mismatch")
    return { result: "failed", code: "hash_mismatch" }
  const refused = /^execute\.refused\.(.+)$/.exec(action)
  if (refused?.[1]) return { result: "refused", code: refused[1] }
  const failed = /^execute\.failed\.(.+)$/.exec(action)
  if (failed?.[1]) return { result: "failed", code: failed[1] }
  return null
}

/** Codes the gate reports as `unknown` whatever the stored state: the write may have been sent. */
const UNKNOWN_CODES: ReadonlySet<string> = new Set([
  "outcome_unknown",
  "outcome_unresolved",
  "changed_during_execution",
])

/** An intent whose latest execution row in the loaded audit log is not a success. */
export type NotRunCandidate = {
  id: string
  seq: number
  ts: string
  code: string
}

/**
 * The intents whose newest execution row (entries are newest first) is a refusal, a failure or
 * an unknown outcome. An intent whose newest row is a success is done and is left out.
 */
export function notRunCandidates(
  entries: readonly AuditEntry[]
): NotRunCandidate[] {
  const seen = new Set<string>()
  const found: NotRunCandidate[] = []
  for (const entry of entries) {
    const id = intentIdOf(entry)
    const row = id === null ? null : executeRow(entry.action)
    if (id === null || row === null || seen.has(id)) continue
    seen.add(id)
    if (row.result !== "executed")
      found.push({ id, seq: entry.seq, ts: entry.ts, code: row.code })
  }
  return found
}

/** The intent's current state: the last transition in its history, oldest first. */
export const currentState = (
  entries: readonly HistoryEntry[]
): string | undefined => entries.at(-1)?.to

/**
 * The outcome the gate reports for this candidate (`executionOutcome` in the gate), or null when
 * the intent is not an approved write that did not run. Refused needs a state of `approved`,
 * which is what makes a retry possible; failed needs `failed`; unknown holds in either.
 */
export function notRunOutcome(
  candidate: Pick<NotRunCandidate, "code">,
  state: string | undefined
): NotRun | null {
  if (state !== "approved" && state !== "failed") return null
  if (UNKNOWN_CODES.has(candidate.code)) return "unknown"
  return state === "failed" ? "failed" : "refused"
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

/** The Queue banner after approving, by what the decision reply said happened. */
export const QUEUE_BANNER: Readonly<Record<NotRun, string>> = {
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
export type RetryFailure = "unreachable" | "not_retryable" | "error"

export const RETRY_FAILURE_TEXT: Readonly<Record<RetryFailure, string>> = {
  unreachable: "Can't reach the gate. Nothing was retried.",
  not_retryable: "Not retried. It is no longer waiting to run.",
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
 * running now); a TypeError is fetch's network failure.
 */
export async function requestRetry(intentId: string): Promise<RetryOutcome> {
  let response: Response
  try {
    response = await fetch(retryUrl(intentId), {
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
  if (response.status === 409)
    return { status: "failed", reason: "not_retryable" }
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
