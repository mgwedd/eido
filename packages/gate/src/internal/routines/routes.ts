import type { DatabaseSync } from "node:sqlite"
import {
  routinesProblem,
  validateGateRoutineAlertRequest,
  validateGateRoutineCheckRequest,
  validateGateRoutineProposeRequest,
  validateGateRoutinesCompletion,
  validateGateRoutineSuggestionAnswer,
  validateGateRoutinesValue,
} from "@eido/schemas"
import type {
  GateProposeRefusal,
  GateRoutineList,
  GateRoutinesPrepared,
  GateRoutinesView,
} from "@eido/schemas"
import { ControlStateError, requireControlState } from "../control-checkpoint"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { OpensAccess, OwnerTableInvalid } from "../owner-table"
import { invalid, jsonBody } from "../phone/shared"
import type { WebAuthnConfig } from "../webauthn"
import { routineProposals } from "./record"
import { alertRun, checkStep, proposeStep } from "./run"
import type { BadIntent, Refused, RoutineRunState } from "./run"
import { declineSuggested, suggestedRoutines } from "./suggestions"
import {
  routinesHash,
  RoutinesStale,
  routinesState,
  routinesTable,
  stopRoutines,
} from "./table"
import { unsendable, wordsProblem } from "./words"

// The routes of the routines (ADR 0025). The owner's session reads and changes them; the data plane
// reads the ones in force and asks for one step of a run at a time. Nothing it can send stores,
// changes or starts a routine.

type RoutineRouteState = { db: DatabaseSync; webAuthn?: WebAuthnConfig }

// ---- The owner's session.

function viewed(db: DatabaseSync): Reply {
  const { verified, routines } = routinesState(db)
  const body: GateRoutinesView = {
    verified,
    hash: routinesHash(routines),
    routines: [...routines],
    suggested: suggestedRoutines(db),
    proposals: routineProposals(db),
  }
  return { status: 200, body }
}

/** What a refused change answers. Anything the owner cannot act on is only "unavailable". */
function changeRefusal(error: unknown): Reply {
  if (error instanceof OwnerTableInvalid)
    return apiError(
      400,
      "invalid_request",
      error.message.replace(/^invalid routines: /, "").slice(0, 300)
    )
  if (error instanceof RoutinesStale)
    return apiError(409, "stale", error.message)
  if (error instanceof OpensAccess)
    return apiError(
      409,
      "opens_access",
      "only pausing and deleting a routine go without your passkey"
    )
  return apiError(503, "unavailable", "the stored routines cannot be verified")
}

/** `GET /routines`: the routines in force, what was suggested, and what became of their changes. */
export const getRoutines = (state: RoutineRouteState): Reply => viewed(state.db)

/** `POST /routines/prepare`: the ceremony over exactly this list and what it replaces. */
export async function prepareRoutinesRoute(
  request: GateRequest,
  { db }: RoutineRouteState
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const shape = validateGateRoutinesValue(parsed.value)
  if (!shape.ok) return invalid("your routines", shape.errors)
  try {
    const value = routinesTable.checked(shape.value)
    const garbled = await unsendable(value.routines)
    if (garbled !== undefined)
      throw new OwnerTableInvalid(
        `${garbled}: Gmail would not send this email exactly as written; use simpler characters or shorter lines`
      )
    if (value.replaces !== routinesHash(routinesState(db).routines))
      throw new RoutinesStale()
    const prepared = routinesTable.prepare(db, value)
    const body: GateRoutinesPrepared = {
      id: prepared.id,
      purpose: "policy.set",
      target: "routines",
      payloadHash: prepared.payloadHash,
      nonce: prepared.nonce,
      challenge: prepared.challenge,
      value,
    }
    return { status: 200, body }
  } catch (error) {
    return changeRefusal(error)
  }
}

/**
 * `POST /routines/complete`: stores the list only inside a verified, single-use passkey assertion
 * over exactly it, and only while it still replaces the routines in force.
 */
export async function completeRoutinesRoute(
  request: GateRequest,
  state: RoutineRouteState
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateRoutinesCompletion(parsed.value)
  if (!checked.ok) return invalid("signed routines", checked.errors)
  if (state.webAuthn === undefined)
    return apiError(503, "unavailable", "WebAuthn is unavailable")
  try {
    routinesTable.set(state.db, checked.value.value, {
      config: state.webAuthn,
      request: checked.value.authorization,
    })
  } catch (error) {
    return error instanceof OwnerTableInvalid || error instanceof RoutinesStale
      ? changeRefusal(error)
      : apiError(409, "already_decided", "the routines were refused")
  }
  return viewed(state.db)
}

/** `POST /routines/stop`: pauses or deletes routines. No passkey. */
export async function stopRoutinesRoute(
  request: GateRequest,
  { db }: RoutineRouteState
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  try {
    stopRoutines(db, parsed.value)
  } catch (error) {
    return changeRefusal(error)
  }
  return viewed(db)
}

/** `POST /routines/suggestions/decline`: takes a suggested routine away. */
export async function declineRoutineRoute(
  request: GateRequest,
  { db }: RoutineRouteState
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  const checked = validateGateRoutineSuggestionAnswer(parsed.value)
  if (!checked.ok) return invalid("a suggested routine", checked.errors)
  return declineSuggested(db, checked.value.id)
    ? viewed(db)
    : apiError(404, "not_found", "no such routine is suggested")
}

// ---- The data plane.

const STEP_PATH = /^\/routines\/([a-z0-9][a-z0-9-]{0,39})\/(propose|alert)$/

/**
 * Whether the routines are only out of reach, not lost: with the Keychain locked nobody can say
 * what the owner signed, so core goes on with the list it had.
 */
function lockedAway(db: DatabaseSync): boolean {
  try {
    requireControlState(db)
    return false
  } catch (error) {
    return (
      error instanceof ControlStateError && error.reason === "keychain_locked"
    )
  }
}

function runRefusal(refusal: Refused | BadIntent): Reply {
  if ("errors" in refusal) {
    const body: GateProposeRefusal = {
      code: "invalid_payload",
      errors: refusal.errors.slice(0, 50).map((error) => error.slice(0, 300)),
    }
    return { status: 422, body }
  }
  const { why, message } = refusal
  // Only core has a model, so nothing here answers for one.
  if (why === "invalid" || why === "model")
    return apiError(400, "invalid_request", message)
  return apiError(why === "rules" ? 403 : 409, why, message)
}

/** The data plane's routine routes, or undefined when the request is not one of them. */
export async function routineDataRoute(
  request: GateRequest,
  state: RoutineRunState,
  execute?: (id: string) => Promise<unknown>
): Promise<Reply | undefined> {
  const { method, path } = request
  const reads = method === "GET" && path === "/routines"
  const checks = method === "POST" && path === "/routines/check"
  const step = method === "POST" ? STEP_PATH.exec(path) : null
  if (!reads && !checks && step === null) return undefined
  if (lockedAway(state.db))
    return apiError(503, "unavailable", "the Mac’s keychain is locked")
  if (reads) {
    const body: GateRoutineList = {
      routines: [...routinesState(state.db).routines],
    }
    return { status: 200, body }
  }
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  if (step === null) {
    const checked = validateGateRoutineCheckRequest(parsed.value)
    if (!checked.ok) return invalid("a routine to check", checked.errors)
    const { routine } = checked.value
    const problem = routinesProblem([routine]) ?? wordsProblem(routine)
    if (problem !== undefined)
      return apiError(400, "invalid_request", problem.slice(0, 300))
    const answer = await checkStep(state, checked.value)
    return answer.ok ? { status: 200, body: answer.check } : runRefusal(answer)
  }
  const [, id = "", what] = step
  if (what === "alert") {
    const checked = validateGateRoutineAlertRequest(parsed.value)
    if (!checked.ok) return invalid("a routine’s alert", checked.errors)
    const answer = alertRun(state, id, checked.value)
    return answer.ok ? { status: 200, body: {} } : runRefusal(answer)
  }
  const checked = validateGateRoutineProposeRequest(parsed.value)
  if (!checked.ok) return invalid("a step of a routine", checked.errors)
  const answer = await proposeStep(state, id, checked.value, execute)
  return answer.ok
    ? { status: answer.created ? 201 : 200, body: answer.result }
    : runRefusal(answer)
}
