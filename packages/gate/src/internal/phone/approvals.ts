import type { DatabaseSync } from "node:sqlite"
import {
  validateGateDecisionRequest,
  validateGateEditRequest,
  validateGateResolveRequest,
} from "@eido/schemas"
import type {
  GateDecisionResult,
  GateIntentHistory,
  GatePrepareApproval,
  GateResolveResult,
  GateRetryResult,
  GateUndoResult,
} from "@eido/schemas"
import { issueNonce, reject, tapApproval, verifyApproval } from "../approvals"
import type { PreparedApproval, TapResult } from "../approvals"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import type { ExecutionResult } from "../executor"
import {
  approvalCard,
  editIntent,
  expireClosed,
  intentHistory,
  intentSummary,
  putUpAgain,
} from "../intents"
import type { EditResult } from "../intents"
import { proposeDraftDiscard } from "../draft-discard"
import { resolveUnknownOutcome } from "../resolve-unknown"
import { worstOutcome } from "../push-notify"
import type { Clock } from "../sessions"
import { notRunOutcome } from "./execution-outcome"
import type { NotRunOutcome } from "./execution-outcome"
import { unaskedNow } from "./retry-tier"
import { jsonBody, invalid } from "./shared"
import type { PhoneState } from "./types"

/** The prepare response for an intent issueNonce just prepared. */
export function prepared(state: PhoneState, approval: PreparedApproval): Reply {
  if (!approval.ok) {
    return approval.code === "not_found"
      ? apiError(404, "not_found", "no such intent")
      : apiError(409, "already_decided", "the intent is no longer pending")
  }
  const card = approvalCard(state.db, approval.intentId)
  if (card === undefined) return apiError(404, "not_found", "no such intent")
  const body: GatePrepareApproval = {
    intentId: approval.intentId,
    kind: card.kind,
    origin: card.origin,
    state: "pending",
    payload: approval.payload,
    payloadHash: approval.payloadHash,
    nonce: approval.nonce,
    documentIds: card.documentIds,
    ...(card.contextPackId === null
      ? {}
      : { contextPackId: card.contextPackId }),
    ...(card.editedFrom === null ? {} : { editedFrom: card.editedFrom }),
    ...(card.rationale === null
      ? {}
      : {
          rationale: card.rationale,
          ...(card.gateRationale ? { rationaleFrom: "gate" as const } : {}),
        }),
    ...(card.injection === null ? {} : { injection: card.injection }),
    ...(putUpAgain(state.db, approval.intentId)
      ? { confirm: "passkey" as const }
      : {}),
  }
  return { status: 200, body }
}

export function history(state: PhoneState, id: string): Reply {
  if (intentSummary(state.db, id) === undefined) {
    return apiError(404, "not_found", "no such intent")
  }
  const body: GateIntentHistory = {
    intentId: id,
    entries: intentHistory(state.db, id),
  }
  return { status: 200, body }
}

type ExecutionOutcome = NonNullable<GateDecisionResult["execution"]>

/** How an approved write ended, from the executor's answer (#913); the rule for a non-success is `notRunOutcome`. */
function executionOutcome(
  db: DatabaseSync,
  id: string,
  result: ExecutionResult
): ExecutionOutcome {
  if (result.ok) return "executed"
  const row = db.prepare("SELECT state FROM intents WHERE id = ?").get(id)
  return notRunOutcome(result.code, row?.["state"])
}

/**
 * The intents whose approved write is running now, per database, whether started by the decision or
 * by a retry: a retry then answers 409 instead of racing the claim and reporting `unknown` for a
 * write that is still in flight.
 */
const executionInFlight = new WeakMap<DatabaseSync, Set<string>>()

function runningIn(db: DatabaseSync): Set<string> {
  const active = executionInFlight.get(db)
  if (active !== undefined) return active
  const running = new Set<string>()
  executionInFlight.set(db, running)
  return running
}

function stopRunning(db: DatabaseSync, id: string): void {
  const running = runningIn(db)
  running.delete(id)
  if (running.size === 0) executionInFlight.delete(db)
}

/** Whether a write is running, or waiting its turn in a batch. */
export function isExecuting(db: DatabaseSync, id: string): boolean {
  return executionInFlight.get(db)?.has(id) ?? false
}

/**
 * `execute` for the writes that run without asking: nobody is watching those, so one that does
 * not run is reported to `notify`. The caller still gets the executor's answer, and a report
 * that cannot be sent never changes it. The phone's own runs report from `runApproved`.
 */
export function executeUnasked(
  db: DatabaseSync,
  execute: (id: string) => Promise<ExecutionResult>,
  notify: (outcome: NotRunOutcome) => Promise<void> | undefined
): (id: string) => Promise<ExecutionResult> {
  return async (id) => {
    let outcome: ExecutionOutcome = "unknown"
    runningIn(db).add(id)
    try {
      const result = await execute(id)
      outcome = executionOutcome(db, id, result)
      return result
    } finally {
      stopRunning(db, id)
      if (outcome !== "executed") {
        void notify(outcome)?.catch(() => undefined)
      }
    }
  }
}

/**
 * Runs several approved writes one after another. All of them count as running from this call, so
 * neither a retry nor the not-run list touches one that is waiting its turn. A write that fails,
 * or throws, does not stop the rest. `done` never rejects; `outcomes` fills as they finish. The
 * owner approved them as one, so one alert at the end stands for all that did not run.
 */
export function runInOrder(
  state: PhoneState,
  ids: readonly string[],
  execute: (id: string) => Promise<ExecutionResult>
): { done: Promise<void>; outcomes: ReadonlyMap<string, ExecutionOutcome> } {
  const running = runningIn(state.db)
  for (const id of ids) running.add(id)
  const outcomes = new Map<string, ExecutionOutcome>()
  const run = async () => {
    for (const id of ids) {
      try {
        outcomes.set(id, await runCounted(state, id, execute))
      } catch {
        // What the write did is not known, which is what the owner is told.
        outcomes.set(id, "unknown")
      }
    }
    const worst = worstOutcome(
      [...outcomes.values()].filter((outcome) => outcome !== "executed")
    )
    if (worst !== undefined) tellNotRun(state, worst)
  }
  return { done: run(), outcomes }
}

/**
 * The owner learns of a write that did not run even when the phone is closed (#952). A push that
 * cannot be sent never changes the outcome the reply reports.
 */
function tellNotRun(state: PhoneState, outcome: NotRunOutcome): void {
  void state.push?.notifyExecution(outcome).catch(() => undefined)
}

/** Runs one approved write and tells the owner when it did not run. */
async function runApproved(
  state: PhoneState,
  id: string,
  execute: (id: string) => Promise<ExecutionResult>
): Promise<ExecutionOutcome> {
  const outcome = await runCounted(state, id, execute)
  if (outcome !== "executed") tellNotRun(state, outcome)
  return outcome
}

/** Runs the approved write and maps the executor's answer; the intent counts as running until it answers. */
async function runCounted(
  state: PhoneState,
  id: string,
  execute: (id: string) => Promise<ExecutionResult>
): Promise<ExecutionOutcome> {
  runningIn(state.db).add(id)
  try {
    return executionOutcome(state.db, id, await execute(id))
  } finally {
    stopRunning(state.db, id)
  }
}

const CLOSED = apiError(
  403,
  "forbidden",
  "your access rules no longer let this be done, so it was let go"
)

/**
 * Runs what the owner just approved. Confirming a field is their answer itself, and core reads it:
 * there is nothing to run.
 */
function runDecided(
  state: PhoneState,
  id: string,
  kind: unknown,
  execute?: (id: string) => Promise<ExecutionResult>
): Promise<ExecutionOutcome | undefined> {
  return execute === undefined || kind === "confirm.field"
    ? Promise.resolve(undefined)
    : runApproved(state, id, execute)
}

const TAP_REFUSALS = {
  not_found: apiError(404, "not_found", "no such intent"),
  not_pending: apiError(
    409,
    "already_decided",
    "the intent is no longer pending"
  ),
  needs_passkey: apiError(
    403,
    "verification_failed",
    "this one is approved with your passkey"
  ),
  closed: CLOSED,
  mismatch: apiError(403, "verification_failed", "the approval was refused"),
} as const satisfies Record<Extract<TapResult, { ok: false }>["code"], Reply>

/**
 * POST /intents/:id/tap: approves a step that eido can undo and that tells nobody, then runs it.
 * The session is enough, and the gate says which kinds that is true of, never the caller.
 */
export async function tap(
  state: PhoneState,
  request: GateRequest,
  id: string,
  now: Clock,
  execute?: (id: string) => Promise<ExecutionResult>
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  if (
    typeof body.value !== "object" ||
    body.value === null ||
    Array.isArray(body.value) ||
    Object.keys(body.value).length !== 0
  )
    return invalid("an empty tap request", ["expected an empty object"])
  if (id.length > 64)
    return apiError(400, "invalid_request", "the intent id is invalid")
  return approveByTap(state, id, now, execute)
}

async function approveByTap(
  state: PhoneState,
  id: string,
  now: Clock,
  execute?: (id: string) => Promise<ExecutionResult>
): Promise<Reply> {
  const kind = intentSummary(state.db, id)?.kind
  const result = tapApproval(state.db, id, now())
  if (!result.ok) return TAP_REFUSALS[result.code]
  const execution = await runDecided(state, id, kind, execute)
  const approved: GateDecisionResult = {
    intentId: id,
    state: "approved",
    nudge: false,
    ...(execution === undefined ? {} : { execution }),
  }
  return { status: 200, body: approved }
}

export async function decision(
  state: PhoneState,
  request: GateRequest,
  id: string,
  now: Clock,
  execute?: (id: string) => Promise<ExecutionResult>
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateDecisionRequest(body.value)
  if (!checked.ok) return invalid("a decision", checked.errors)
  const decided = checked.value
  if (decided.intentId !== id) {
    return apiError(400, "invalid_request", "intentId does not match the path")
  }
  if (decided.decision === "approved") {
    const row = state.db
      .prepare("SELECT kind, state FROM intents WHERE id = ?")
      .get(id)
    if (row === undefined) {
      return apiError(404, "not_found", "no such intent")
    }
    if (row["state"] !== "pending") {
      return apiError(409, "already_decided", "the intent is no longer pending")
    }
    if (expireClosed(state.db, id)) return CLOSED
    // With no signature it is a tap, and is held to what a tap may approve.
    if (!("assertion" in decided) || !("nonce" in decided))
      return approveByTap(state, id, now, execute)
    const result = verifyApproval(
      state.db,
      state.webAuthn,
      {
        intentId: id,
        nonce: decided.nonce,
        assertion: decided.assertion,
      },
      {
        now,
        threshold: state.nudge?.threshold,
        windowMs: state.nudge?.windowMs,
      }
    )
    if (!result.ok) {
      return apiError(403, "verification_failed", "the approval was refused")
    }
    const execution = await runDecided(state, id, row["kind"], execute)
    const approved: GateDecisionResult = {
      intentId: id,
      state: "approved",
      nudge: result.nudge,
      ...(execution === undefined ? {} : { execution }),
    }
    return { status: 200, body: approved }
  }
  const result = reject(state.db, id, decided.reasonCode)
  if (!result.ok) {
    return result.code === "not_found"
      ? apiError(404, "not_found", "no such intent")
      : apiError(409, "already_decided", "the intent is no longer pending")
  }
  const rejected: GateDecisionResult = { intentId: id, state: "rejected" }
  return { status: 200, body: rejected }
}

const EDIT_REFUSALS = {
  not_found: [404, "not_found", "no such intent"],
  not_pending: [409, "already_decided", "the intent is no longer pending"],
  invalid_payload: [422, "invalid_request", "the edited intent is not valid"],
  kind_changed: [422, "invalid_request", "an edit cannot change the kind"],
  forbidden: [403, "forbidden", "policy forbids the edited intent"],
  tier_changed: [409, "tier_changed", "the edit would change the tier"],
} as const satisfies Record<
  Extract<EditResult, { ok: false }>["code"],
  readonly [number, Parameters<typeof apiError>[1], string]
>

export async function edit(
  state: PhoneState,
  request: GateRequest,
  id: string
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateEditRequest(body.value)
  if (!checked.ok) return invalid("an edit", checked.errors)
  const result = editIntent(
    state.db,
    state.policy,
    id,
    checked.value.intent,
    "approver"
  )
  if (!result.ok) {
    const [status, code, message] = EDIT_REFUSALS[result.code]
    const detail =
      result.code === "invalid_payload" && result.errors !== undefined
        ? `${message}: ${(result.errors[0] ?? "").slice(0, 200)}`
        : message
    return apiError(status, code, detail)
  }
  state.push?.notifyPending()
  return prepared(state, issueNonce(state.db, result.intentId))
}

const undoInFlight = new WeakMap<DatabaseSync, Set<string>>()

export async function discardDraft(
  state: PhoneState,
  request: GateRequest,
  id: string
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  if (
    typeof body.value !== "object" ||
    body.value === null ||
    Array.isArray(body.value) ||
    Object.keys(body.value).length !== 0 ||
    id.length > 64
  )
    return apiError(
      400,
      "invalid_request",
      "expected an execution id and an empty object"
    )
  const proposed = proposeDraftDiscard(state.db, state.policy, id)
  if (proposed === undefined)
    return apiError(
      409,
      "unavailable",
      "this draft cannot be proposed for discard"
    )
  state.push?.notifyPending()
  return { status: 201, body: proposed }
}

export async function undo(
  state: PhoneState,
  request: GateRequest,
  id: string,
  executeUndo?: (id: string) => Promise<ExecutionResult>
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  if (
    typeof body.value !== "object" ||
    body.value === null ||
    Array.isArray(body.value) ||
    Object.keys(body.value).length !== 0
  ) {
    return invalid("an empty undo request", ["expected an empty object"])
  }
  if (id.length > 64) {
    return apiError(400, "invalid_request", "the execution id is invalid")
  }
  if (executeUndo === undefined) {
    return apiError(503, "unavailable", "undo is not configured")
  }
  const activeUndos = undoInFlight.get(state.db)
  if (activeUndos?.has(id)) {
    return apiError(
      409,
      "already_decided",
      "this execution is already being undone"
    )
  }
  if (
    state.db
      .prepare("SELECT 1 FROM execution_undos WHERE intent_id=?")
      .get(id) !== undefined
  ) {
    return apiError(
      409,
      "already_decided",
      "this execution has already been undone"
    )
  }
  const undos = activeUndos ?? new Set<string>()
  if (activeUndos === undefined) undoInFlight.set(state.db, undos)
  undos.add(id)
  try {
    const result = await executeUndo(id)
    if (result.ok) {
      const response: GateUndoResult = { id, undone: true }
      return { status: 200, body: response }
    }
    if (result.code === "not_found") {
      return apiError(404, "not_found", "no such execution")
    }
    // The undo may have run: the same rule that reports an execute as `unknown` (#922). It is
    // never "cannot be undone" (409), which tells the owner nothing moved; the claim is kept, so
    // a retry answers the same and the attempt is never repeated.
    if (notRunOutcome(result.code, null) === "unknown") {
      return apiError(
        503,
        "unavailable",
        "the undo may have run; its outcome is unknown"
      )
    }
    if (
      result.code === "upstream_error" ||
      result.code === "session_unavailable" ||
      result.code === "connector_unavailable" ||
      result.code === "connector_misconfigured" ||
      result.code === "unknown_writer"
    ) {
      return apiError(503, "unavailable", "undo could not be completed")
    }
    return apiError(409, "already_decided", "this execution cannot be undone")
  } catch {
    return apiError(503, "unavailable", "undo could not be completed")
  } finally {
    undos.delete(id)
    if (undos.size === 0) undoInFlight.delete(state.db)
  }
}

/**
 * Runs an approved write again with no new approval (#913): the case where the session bridge was
 * down and the executor refused before sending anything (`session_unavailable`), which leaves the
 * intent `approved` with no attempt claimed. The executor still checks the signed approval, the pin
 * and every other rule, and a write that was sent and has no recorded result answers
 * `outcome_unresolved`, so it is never run twice: that comes back as `unknown`.
 *
 * A write that ran without asking has no signed approval for the executor to check, so it runs again
 * only while the owner's permissions still let it: after they tightened them it is refused.
 */
export async function retry(
  state: PhoneState,
  request: GateRequest,
  id: string,
  execute?: (id: string) => Promise<ExecutionResult>
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  if (
    typeof body.value !== "object" ||
    body.value === null ||
    Array.isArray(body.value) ||
    Object.keys(body.value).length !== 0
  ) {
    return invalid("an empty retry request", ["expected an empty object"])
  }
  if (id.length > 64) {
    return apiError(400, "invalid_request", "the execution id is invalid")
  }
  if (execute === undefined) {
    return apiError(503, "unavailable", "execution is not configured")
  }
  const row = state.db
    .prepare("SELECT state, tier, payload_json FROM intents WHERE id = ?")
    .get(id)
  if (row === undefined) return apiError(404, "not_found", "no such intent")
  if (row["state"] !== "approved") {
    return apiError(
      409,
      "already_decided",
      "this intent is not an approved write waiting to run"
    )
  }
  if (isExecuting(state.db, id)) {
    return apiError(409, "already_decided", "this write is already running")
  }
  if (row["tier"] === "auto") {
    const now = unaskedNow(state, id, String(row["payload_json"]))
    if (now === "asks")
      return apiError(
        409,
        "tier_changed",
        "your permissions no longer let this run without asking; ask for it again to approve it"
      )
    if (now === "off") {
      const refused: GateRetryResult = { id, execution: "refused" }
      return { status: 200, body: refused }
    }
  }
  try {
    const response: GateRetryResult = {
      id,
      execution: await runApproved(state, id, execute),
    }
    return { status: 200, body: response }
  } catch {
    return apiError(503, "unavailable", "the write could not be run")
  }
}

/**
 * Records the owner's answer for an approved write whose outcome is unknown (#981): did it happen
 * or not. Nothing is sent and nothing runs again: `happened: true` marks the intent executed,
 * `happened: false` marks it failed, each with one audit row. A write still running, an intent
 * that is not an unknown-outcome write, and a second answer all get 409 `outcome_not_unknown`.
 */
export async function resolve(
  state: PhoneState,
  request: GateRequest,
  id: string
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateResolveRequest(body.value)
  if (!checked.ok) return invalid("a resolve request", checked.errors)
  if (id.length > 64) {
    return apiError(400, "invalid_request", "the intent id is invalid")
  }
  if (executionInFlight.get(state.db)?.has(id)) {
    return apiError(
      409,
      "outcome_not_unknown",
      "this write is still running; its outcome is not unknown"
    )
  }
  const result = resolveUnknownOutcome(state.db, id, checked.value.happened)
  if (!result.ok) {
    return result.code === "not_found"
      ? apiError(404, "not_found", "no such intent")
      : apiError(
          409,
          "outcome_not_unknown",
          "this intent is not a write with an unknown outcome"
        )
  }
  const response: GateResolveResult = { id, state: result.state }
  return { status: 200, body: response }
}
