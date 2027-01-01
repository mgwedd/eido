import type { DatabaseSync } from "node:sqlite"
import {
  noWider,
  validateGateDecisionRequest,
  validateGateEditRequest,
  validateGateResolveRequest,
  validateGateTapRequest,
} from "@eido/schemas"
import type {
  GateDecisionResult,
  GateIntentHistory,
  GatePrepareApproval,
  GateResolveResult,
  GateRetryResult,
  GateTapRequest,
} from "@eido/schemas"
import { issueNonce, reject, tapApproval, verifyApproval } from "../approvals"
import type { TapResult } from "../approvals"
import { asIfSigned, givenOf, onceSent } from "../assistant/listening"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { EIDO } from "../decisions/places"
import { stepRules } from "../decisions/step-rules"
import type { ExecutionResult } from "../executor"
import {
  approvalCard,
  editIntent,
  expireAgain,
  expireClosed,
  intentHistory,
  intentSummary,
  lapsedIntent,
  lapseFor,
} from "../intents"
import type { EditResult } from "../intents"
import { proposeDraftDiscard } from "../draft-discard"
import { resolveUnknownOutcome } from "../resolve-unknown"
import { worstOutcome } from "../push-notify"
import { routineOf } from "../routines/record"
import type { Clock } from "../sessions"
import { aboutApproval } from "./about"
import { sortActive } from "../mail-sort/runs"
import { notRunOutcome } from "./execution-outcome"
import type { NotRunOutcome } from "./execution-outcome"
import { intentIn } from "../stored-intent"
import { lapsedNow, lapsedReply } from "./lapsed"
import { unaskedNow } from "./retry-tier"
import { forAWhile } from "./reply-wait"
import { approvalRefused, jsonBody, invalid } from "./shared"
import type { PhoneState } from "./types"

const ALL = { see: 100, hide: [] }

/** The most the rules leave of the replies to an email that asks to hear them, when that is not all. */
function repliesMost(
  db: DatabaseSync,
  party: string,
  payload: string
): Pick<GatePrepareApproval, "repliesMost"> {
  const email = intentIn(payload)
  if (email?.kind !== "email.send") return {}
  const { replies } = email
  if (replies === undefined) return {}
  const { see, hide } = givenOf(
    onceSent(stepRules(db), email),
    asIfSigned(party, email, { ...replies, ...ALL })
  )
  return noWider(ALL, { see, hide })
    ? {}
    : { repliesMost: { see, hide: [...hide] } }
}

/**
 * Prepares an intent for approval: its payload with a fresh nonce, and what the gate can say beside
 * it. That is read first, since it can take a while, and an intent's payload never changes.
 */
export async function prepared(
  state: PhoneState,
  id: string,
  now: Clock
): Promise<Reply> {
  const about =
    intentSummary(state.db, id)?.state === "pending"
      ? await aboutApproval(state.db, state.about ?? {}, id)
      : undefined
  const approval = issueNonce(state.db, id, now())
  // Its time can be up just now, while that was read.
  const lapsed = approval.ok ? undefined : lapsedIntent(state.db, id)
  if (lapsed !== undefined) return lapsedReply(lapsed.reason)
  if (!approval.ok) {
    return approval.code === "not_found"
      ? apiError(404, "not_found", "no such intent")
      : apiError(409, "already_decided", "the intent is no longer pending")
  }
  const card = approvalCard(state.db, approval.intentId)
  if (card === undefined) return apiError(404, "not_found", "no such intent")
  const routine = routineOf(state.db, approval.intentId)
  const lapse = lapseFor(state.db, approval.intentId)
  const body: GatePrepareApproval = {
    intentId: approval.intentId,
    kind: card.kind,
    party: card.party,
    origin: card.origin,
    state: "pending",
    payload: approval.payload,
    payloadHash: approval.payloadHash,
    nonce: approval.nonce,
    documentIds: card.documentIds,
    ...(lapse === undefined
      ? {}
      : { lapsesAt: new Date(lapse.at).toISOString() }),
    ...(card.contextPackId === null
      ? {}
      : { contextPackId: card.contextPackId }),
    ...(card.editedFrom === null ? {} : { editedFrom: card.editedFrom }),
    ...(card.rationale === null
      ? {}
      : {
          rationale: card.rationale,
          // The gate writes the note for everything another party asks for.
          ...(card.party === EIDO ? {} : { rationaleFrom: "gate" as const }),
          ...(card.warnings.length === 0 ? {} : { warnings: card.warnings }),
        }),
    ...(card.injection === null ? {} : { injection: card.injection }),
    ...(routine === undefined ? {} : { routine }),
    ...repliesMost(state.db, card.party, approval.payload),
    confirm: card.confirm,
    ...(about === undefined ? {} : { about }),
  }
  return { status: 200, body }
}

/** POST /approvals/:id/nonce: the card of a proposal that still waits. */
export async function prepare(
  state: PhoneState,
  id: string,
  now: Clock
): Promise<Reply> {
  return (await lapsedNow(state, id, now)) ?? prepared(state, id, now)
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

/** How a write that ended did. */
type ExecutionOutcome = Exclude<
  NonNullable<GateDecisionResult["execution"]>,
  "running"
>

/** Clearing an inbox can take minutes: its reply does not wait for the end. */
export const isSort = (db: DatabaseSync, id: string): boolean =>
  intentSummary(db, id)?.kind === "email.sort"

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
 * not run is reported to `notify`, and one that did to `made`. The caller still gets the
 * executor's answer, and a report that cannot be sent never changes it. The phone's own runs report
 * from `runApproved`.
 */
export function executeUnasked(
  db: DatabaseSync,
  execute: (id: string) => Promise<ExecutionResult>,
  notify: (outcome: NotRunOutcome) => Promise<void> | undefined,
  made: (id: string) => Promise<void> | undefined = () => undefined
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
      void (async () => {
        await (outcome === "executed" ? made(id) : notify(outcome))
      })().catch(() => undefined)
    }
  }
}

/**
 * Runs several approved writes one after another. All of them count as running from this call, so
 * neither a retry nor the not-run list touches one that is waiting its turn. A write that fails,
 * or throws, does not stop the rest. Clearing an inbox runs beside the others, since one mailbox
 * may be slow or away while another is not. `done` never rejects; `outcomes` fills as they finish. The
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
  const one = async (id: string) => {
    try {
      outcomes.set(id, await runCounted(state, id, execute))
    } catch {
      // What the write did is not known, which is what the owner is told.
      outcomes.set(id, "unknown")
    }
  }
  const run = async () => {
    const beside = ids.filter((id) => isSort(state.db, id)).map(one)
    for (const id of ids) if (!isSort(state.db, id)) await one(id)
    await Promise.all(beside)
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

/** Runs one approved write for a reply, which does not wait long for a cleared inbox. */
async function runForReply(
  state: PhoneState,
  id: string,
  execute: (id: string) => Promise<ExecutionResult>,
  replyMs?: number
): Promise<NonNullable<GateDecisionResult["execution"]>> {
  const run = runApproved(state, id, execute)
  return isSort(state.db, id)
    ? ((await forAWhile(run, replyMs)) ?? "running")
    : await run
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

const AGAIN = apiError(
  409,
  "already_decided",
  "the same change was asked for again, so this one was let go"
)

/**
 * Runs what the owner just approved. Confirming a field is their answer itself, and core reads it:
 * there is nothing to run.
 */
function runDecided(
  state: PhoneState,
  id: string,
  kind: unknown,
  execute?: (id: string) => Promise<ExecutionResult>,
  replyMs?: number
): Promise<GateDecisionResult["execution"]> {
  return execute === undefined || kind === "confirm.field"
    ? Promise.resolve(undefined)
    : runForReply(state, id, execute, replyMs)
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
  // `lapsedNow` answers first, with why.
  lapsed: apiError(409, "lapsed", "its time was up"),
  mismatch: apiError(403, "verification_failed", "the approval was refused"),
} as const satisfies Record<
  Exclude<Extract<TapResult, { ok: false }>["code"], "changed">,
  Reply
>

/**
 * POST /intents/:id/tap: approves a step that eido can undo and that tells nobody, then runs it.
 * The session is enough, and the gate says which kinds that is true of, never the caller. The body
 * names the payload the owner was shown, and another one is not approved.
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
  const checked = validateGateTapRequest(body.value)
  if (!checked.ok) return invalid("a tap", checked.errors)
  if (id.length > 64)
    return apiError(400, "invalid_request", "the intent id is invalid")
  return (
    (await lapsedNow(state, id, now)) ??
    approveByTap(state, id, checked.value, now, execute)
  )
}

async function approveByTap(
  state: PhoneState,
  id: string,
  shown: GateTapRequest,
  now: Clock,
  execute?: (id: string) => Promise<ExecutionResult>
): Promise<Reply> {
  const kind = intentSummary(state.db, id)?.kind
  const result = tapApproval(state.db, id, shown, now())
  if (!result.ok)
    return result.code === "changed"
      ? approvalRefused(result.code, id)
      : TAP_REFUSALS[result.code]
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
  execute?: (id: string) => Promise<ExecutionResult>,
  replyMs?: number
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
    const lapsed = await lapsedNow(state, id, now)
    if (lapsed !== undefined) return lapsed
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
    if (expireAgain(state.db, id)) return AGAIN
    // With no signature it is a tap, and is held to what a tap may approve.
    if ("payloadHash" in decided)
      return approveByTap(state, id, decided, now, execute)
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
    const execution = await runDecided(state, id, row["kind"], execute, replyMs)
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
    const lapsed = lapsedIntent(state.db, id)
    if (lapsed !== undefined) return lapsedReply(lapsed.reason)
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
  id: string,
  now: Clock
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateEditRequest(body.value)
  if (!checked.ok) return invalid("an edit", checked.errors)
  const lapsed = await lapsedNow(state, id, now)
  if (lapsed !== undefined) return lapsed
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
  return prepared(state, result.intentId, now)
}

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
  execute?: (id: string) => Promise<ExecutionResult>,
  replyMs?: number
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
  if (isExecuting(state.db, id) || sortActive(state.db, id)) {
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
      execution: await runForReply(state, id, execute, replyMs),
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
