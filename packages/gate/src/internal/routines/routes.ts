import type { DatabaseSync } from "node:sqlite"
import {
  routinesProblem,
  validateGateRoutineAlertRequest,
  validateGateRoutineCheckRequest,
  validateGateRoutineProposeRequest,
  validateGateRoutineSuggestionAnswer,
} from "@eido/schemas"
import type {
  GateProposeRefusal,
  GateRoutineList,
  GateRoutinesView,
} from "@eido/schemas"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { invalid, jsonBody } from "../phone/shared"
import { routineProposals } from "./record"
import { alertRun, checkStep, proposeStep } from "./run"
import type { BadIntent, Refused, RoutineRunState } from "./run"
import { RoutinesStale, saveRoutines } from "./save"
import { declineSuggested, suggestedRoutines } from "./suggestions"
import {
  routinesHash,
  RoutinesInvalid,
  routinesState,
  RoutinesUnverified,
  verifiedRoutines,
} from "./table"
import { wordsProblem } from "./words"

// The routes of the routines (ADR 0026). The owner's session reads and changes them; the data plane
// reads the ones in force and asks for one step of a run at a time. Nothing it can send stores,
// changes or starts a routine.

type RoutineRouteState = { db: DatabaseSync }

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
  if (error instanceof RoutinesInvalid)
    return apiError(400, "invalid_request", error.message.slice(0, 300))
  if (error instanceof RoutinesStale)
    return apiError(409, "stale", error.message)
  return apiError(503, "unavailable", "the routines cannot be saved now")
}

/** `GET /routines`: the routines in force, what was suggested, and what became of their changes. */
export const getRoutines = (state: RoutineRouteState): Reply => viewed(state.db)

/** `POST /routines/save`: the owner's whole list, in place of the one it was made from. */
export async function saveRoutinesRoute(
  request: GateRequest,
  { db }: RoutineRouteState
): Promise<Reply> {
  const parsed = await jsonBody(request)
  if (!parsed.ok) return parsed.reply
  try {
    await saveRoutines(db, parsed.value)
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

/**
 * The data plane's routine routes, or undefined when the request is not one of them. While nobody
 * can say what the owner saved, the Keychain locked or the stored list changed, all of them answer
 * that they are unavailable.
 */
export async function routineDataRoute(
  request: GateRequest,
  state: RoutineRunState,
  execute?: (id: string) => Promise<unknown>
): Promise<Reply | undefined> {
  try {
    return await dataReply(request, state, execute)
  } catch (error) {
    if (error instanceof RoutinesUnverified)
      return apiError(503, "unavailable", error.message)
    throw error
  }
}

async function dataReply(
  request: GateRequest,
  state: RoutineRunState,
  execute?: (id: string) => Promise<unknown>
): Promise<Reply | undefined> {
  const { method, path } = request
  const reads = method === "GET" && path === "/routines"
  const checks = method === "POST" && path === "/routines/check"
  const step = method === "POST" ? STEP_PATH.exec(path) : null
  if (!reads && !checks && step === null) return undefined
  const routines = verifiedRoutines(state.db)
  if (reads) {
    const body: GateRoutineList = { routines: [...routines] }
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
