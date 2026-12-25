import {
  validateGateBatchDecisionRequest,
  validateGateTapDecisionRequest,
} from "@eido/schemas"
import type { GateApiError, GateBatchDecisionResult } from "@eido/schemas"
import { tapApprovals } from "../approvals"
import type { TapsResult } from "../approvals"
import { verifyBatchApproval } from "../batch-approval"
import type { BatchRefusal } from "../batch-approval"
import type { ExecutionResult } from "../executor"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { intentSummary } from "../intents"
import type { Clock } from "../sessions"
import { runInOrder } from "./approvals"
import { invalid, jsonBody } from "./shared"
import type { PhoneState } from "./types"

/**
 * How long the batch reply waits for the writes. Ten writes can take minutes, longer than a
 * phone or a proxy holds a request open, so what has not finished by now is reported `running`.
 */
export const BATCH_REPLY_MS = 20_000

const REFUSAL_TEXT: Readonly<Record<BatchRefusal, string>> = {
  duplicate: "the batch names an item twice",
  not_found: "no such intent",
  not_pending: "an item is no longer pending",
  stale: "an item was prepared again since it was signed",
  changed: "an item no longer matches its payload hash",
  ineligible: "an item can only be approved on its own",
  signature: "the approval was refused",
}

/** POST /approvals/batch/decision: approves every item or none, then runs them in order. */
export async function batchDecision(
  state: PhoneState,
  request: GateRequest,
  now: Clock,
  execute?: (id: string) => Promise<ExecutionResult>,
  replyMs: number = BATCH_REPLY_MS
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateBatchDecisionRequest(body.value)
  if (!checked.ok) return invalid("a batch decision", checked.errors)
  const result = verifyBatchApproval(state.db, state.webAuthn, checked.value, {
    now,
    threshold: state.nudge?.threshold,
    windowMs: state.nudge?.windowMs,
  })
  if (!result.ok) return refused(result.reason, result.intentId)
  return approvedAll(state, result.intentIds, result.nudge, replyMs, execute)
}

const TAP_REASONS = {
  duplicate: "duplicate",
  not_found: "not_found",
  not_pending: "not_pending",
  closed: "not_pending",
  lapsed: "not_pending",
  needs_passkey: "ineligible",
  alone: "ineligible",
  mismatch: "changed",
  changed: "changed",
} as const satisfies Record<
  Extract<TapsResult, { ok: false }>["code"],
  BatchRefusal
>

/** POST /intents/tap: approves every item with one tap, or none, then runs them in order. */
export async function tapMany(
  state: PhoneState,
  request: GateRequest,
  now: Clock,
  execute?: (id: string) => Promise<ExecutionResult>,
  replyMs: number = BATCH_REPLY_MS
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateTapDecisionRequest(body.value)
  if (!checked.ok) return invalid("several taps", checked.errors)
  const result = tapApprovals(state.db, checked.value.items, now())
  if (!result.ok) return refused(TAP_REASONS[result.code], result.intentId)
  return approvedAll(state, result.intentIds, false, replyMs, execute)
}

function refused(reason: BatchRefusal, intentId?: string): Reply {
  if (reason === "not_found")
    return apiError(404, "not_found", REFUSAL_TEXT.not_found)
  const refusal: GateApiError = {
    code: "batch_refused",
    reason,
    ...(intentId === undefined ? {} : { intentId }),
    message: REFUSAL_TEXT[reason],
  }
  return { status: reason === "signature" ? 403 : 409, body: refusal }
}

/** Waits for `work`, but no longer than `ms`: what it does goes on after that. */
export async function forAWhile(
  work: Promise<void>,
  ms: number
): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
    }),
  ])
  clearTimeout(timer)
}

/** Runs what was approved, but for an answer about a field, where there is nothing to run. */
async function approvedAll(
  state: PhoneState,
  intentIds: readonly string[],
  nudge: boolean,
  replyMs: number,
  execute?: (id: string) => Promise<ExecutionResult>
): Promise<Reply> {
  const runs =
    execute === undefined
      ? []
      : intentIds.filter(
          (id) => intentSummary(state.db, id)?.kind !== "confirm.field"
        )
  const run =
    execute === undefined || runs.length === 0
      ? undefined
      : runInOrder(state, runs, execute)
  if (run !== undefined) await forAWhile(run.done, replyMs)
  const approved: GateBatchDecisionResult = {
    state: "approved",
    nudge,
    items: intentIds.map((intentId) => ({
      intentId,
      ...(runs.includes(intentId)
        ? { execution: run?.outcomes.get(intentId) ?? "running" }
        : {}),
    })),
  }
  return { status: 200, body: approved }
}
