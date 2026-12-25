import {
  validateGateUpdateCompletion,
  validateGateUpdatePrepare,
} from "@eido/schemas"
import type { GateControlPrepared } from "@eido/schemas"
import { SUPERVISOR_UNAVAILABLE, supervisorFailure } from "../admin-routes"
import { controlRefusal } from "../control-approvals"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import type { Clock } from "../sessions"
import {
  approveUpdate,
  auditUpdateRefused,
  prepareUpdate,
  UPDATE_TARGET,
} from "../stack-update"
import { SupervisorRequestError } from "../supervisor-client"
import type { SupervisorClient } from "../supervisor-client"
import { invalid, jsonBody } from "./shared"
import type { PhoneState } from "./types"

// The update card's routes (ADR 0025). Reading, looking and closing the news need the session.
// Installing needs the owner's signature over the exact offer: the gate verifies and audits it,
// then hands it on, and the supervisor verifies it again before it starts anything.

const NOT_OFFERED = () =>
  apiError(404, "not_found", "this update is no longer offered")
const UNVERIFIED = () =>
  apiError(403, "verification_failed", "the update approval was refused")

/** The reply for a supervisor failure on an update route, in the update's own words. */
function updateFailure(error: unknown): Reply {
  if (error instanceof SupervisorRequestError) {
    if (error.code === "not_found") return NOT_OFFERED()
    if (error.code === "invalid_body") return UNVERIFIED()
    if (error.code === "busy")
      return apiError(503, "busy", "an update or a restart is running")
    if (error.code === "unsupported")
      return apiError(
        501,
        "unsupported_platform",
        "eido cannot update itself from here on this Mac"
      )
  }
  return supervisorFailure(error)
}

async function relay(
  state: PhoneState,
  status: number,
  ask: (supervisor: SupervisorClient) => Promise<unknown>
): Promise<Reply> {
  if (state.supervisor === undefined) return SUPERVISOR_UNAVAILABLE
  try {
    return { status, body: await ask(state.supervisor) }
  } catch (error) {
    return updateFailure(error)
  }
}

/** `GET /update`: the version that runs, the offer, the update that runs now and the last one. */
export const updateRoute = (state: PhoneState): Promise<Reply> =>
  relay(state, 200, (supervisor) => supervisor.update())

/** `POST /update/look`: asks GitHub for a newer version now. The answer comes with `GET /update`. */
export const lookForUpdateRoute = (state: PhoneState): Promise<Reply> =>
  relay(state, 202, (supervisor) => supervisor.lookForUpdate())

/** `POST /update/again`: offers the version eido went back from once more, because the owner asks. */
export const offerUpdateAgainRoute = (state: PhoneState): Promise<Reply> =>
  relay(state, 200, (supervisor) => supervisor.offerUpdateAgain())

/** `POST /update/seen`: the owner has seen how the last update ended. */
export const updateSeenRoute = (state: PhoneState): Promise<Reply> =>
  relay(state, 200, (supervisor) => supervisor.updateSeen())

/** `POST /update/prepare`: the ceremony for the commit the owner was shown, if it is still offered. */
export async function prepareUpdateRoute(
  state: PhoneState,
  request: GateRequest,
  now: Clock
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateUpdatePrepare(body.value)
  if (!checked.ok) return invalid("an update to prepare", checked.errors)
  if (state.supervisor === undefined) return SUPERVISOR_UNAVAILABLE
  let offer
  try {
    offer = (await state.supervisor.update()).offer
  } catch (error) {
    return updateFailure(error)
  }
  const prepared = prepareUpdate(state.db, offer, checked.value.commit, now)
  if (prepared === undefined) return NOT_OFFERED()
  const reply: GateControlPrepared = {
    ...prepared,
    purpose: "policy.set",
    target: UPDATE_TARGET,
  }
  return { status: 200, body: reply }
}

/** `POST /update/complete`: verifies the signature, then hands it to the supervisor to install. */
export async function completeUpdateRoute(
  state: PhoneState,
  request: GateRequest,
  now: Clock
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateUpdateCompletion(body.value)
  if (!checked.ok) return invalid("a signed update", checked.errors)
  const { payload, authorization } = checked.value
  const { supervisor } = state
  if (supervisor === undefined) return SUPERVISOR_UNAVAILABLE
  let known
  try {
    known = await supervisor.update()
  } catch (error) {
    return updateFailure(error)
  }
  const approved = approveUpdate(
    state.db,
    known.offer,
    payload,
    { config: state.webAuthn, request: authorization },
    now
  )
  if (!approved.ok) {
    if (approved.code === "not_offered") return NOT_OFFERED()
    return approved.code === "stale"
      ? controlRefusal(approved.error, UNVERIFIED())
      : UNVERIFIED()
  }
  try {
    const started = await supervisor.startUpdate({
      payload,
      approvalId: authorization.id,
      nonce: authorization.nonce,
      assertion: authorization.assertion,
    })
    return { status: 202, body: started }
  } catch (error) {
    if (
      error instanceof SupervisorRequestError &&
      error.code !== "bad_response"
    ) {
      auditUpdateRefused(state.db, known.offer?.commit, payload, error.code)
      return updateFailure(error)
    }
    // Only a refusal says that nothing started. The answer was lost, so the update may be running:
    // the reply is what was known before, and GET /update tells.
    return { status: 202, body: known }
  }
}
