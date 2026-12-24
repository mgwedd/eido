import { validateGateBatchDecisionRequest } from "@eido/schemas"
import type { GateApiError, GateBatchDecisionResult } from "@eido/schemas"
import { verifyBatchApproval } from "../batch-approval"
import type { BatchRefusal } from "../batch-approval"
import type { ExecutionResult } from "../executor"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import type { Clock } from "../sessions"
import { runInOrder } from "./approvals"
import { REPLY_WAIT_MS, within } from "./reply-wait"
import { invalid, jsonBody } from "./shared"
import type { PhoneState } from "./types"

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
  replyMs: number = REPLY_WAIT_MS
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
  if (!result.ok) {
    if (result.reason === "not_found") {
      return apiError(404, "not_found", REFUSAL_TEXT.not_found)
    }
    const refusal: GateApiError = {
      code: "batch_refused",
      reason: result.reason,
      ...(result.intentId === undefined ? {} : { intentId: result.intentId }),
      message: REFUSAL_TEXT[result.reason],
    }
    return { status: result.reason === "signature" ? 403 : 409, body: refusal }
  }
  const run =
    execute === undefined
      ? undefined
      : runInOrder(state, result.intentIds, execute)
  if (run !== undefined) await within(run.done, replyMs)
  const approved: GateBatchDecisionResult = {
    state: "approved",
    nudge: result.nudge,
    items: result.intentIds.map((intentId) => ({
      intentId,
      ...(run === undefined
        ? {}
        : { execution: run.outcomes.get(intentId) ?? "running" }),
    })),
  }
  return { status: 200, body: approved }
}
