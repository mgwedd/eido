import {
  validateGateApnsRegistration,
  validateGatePushReceipts,
  validateGatePushRegistration,
} from "@eido/schemas"
import { isLiveDevice, registerApnsToken } from "../apns-tokens"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import {
  PushHostRefused,
  checkedSubscription,
  preparePushRegistration,
  registerPushSubscription,
} from "../push-subscriptions"
import { pushReliability, recordReceipts } from "../push-reliability"
import { sessionCredential, sessionToken } from "../sessions"
import type { Clock } from "../sessions"
import { jsonBody, invalid } from "./shared"
import type { PhoneState } from "./types"

const hostRefused = () =>
  apiError(
    422,
    "push_host_refused",
    "this browser's push service is not one the gate sends to"
  )

export async function preparePush(
  state: PhoneState,
  request: GateRequest
): Promise<Reply> {
  if (state.push === undefined)
    return apiError(503, "unavailable", "push is not configured")
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  try {
    checkedSubscription(body.value)
    return { status: 200, body: preparePushRegistration(state.db, body.value) }
  } catch (error) {
    if (error instanceof PushHostRefused) return hostRefused()
    return apiError(400, "invalid_request", "invalid push subscription")
  }
}

export async function registerPush(
  state: PhoneState,
  request: GateRequest
): Promise<Reply> {
  if (state.push === undefined)
    return apiError(503, "unavailable", "push is not configured")
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGatePushRegistration(body.value)
  if (!checked.ok) return invalid("a push registration", checked.errors)
  try {
    const id = registerPushSubscription(state.db, checked.value.subscription, {
      config: state.webAuthn,
      request: checked.value.approval,
    })
    return { status: 201, body: { id } }
  } catch (error) {
    if (error instanceof PushHostRefused) return hostRefused()
    return apiError(403, "verification_failed", "push registration refused")
  }
}

/**
 * Sends one measurement probe to every verified subscription (#40) and returns how each send
 * ended: the push service's status per subscription, never a payload.
 */
export async function probePush(state: PhoneState): Promise<Reply> {
  if (state.push === undefined)
    return apiError(503, "unavailable", "push is not configured")
  const sends = await state.push.probe()
  return {
    status: 200,
    body: {
      sends: sends.map(({ id, subscriptionId, outcome, status }) => ({
        probe: id,
        subscriptionId,
        outcome,
        ...(status === undefined ? {} : { status }),
      })),
    },
  }
}

/** Takes the probe receipts a device's service worker logged (#40). */
export async function pushReceipts(
  state: PhoneState,
  request: GateRequest,
  now: () => number
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGatePushReceipts(body.value)
  if (!checked.ok) return invalid("push receipts", checked.errors)
  recordReceipts(state.db, checked.value, now())
  return { status: 200, body: { stored: checked.value.receipts.length } }
}

/** The measurement's verdict so far against the thresholds of the decision on #40. */
export function pushReliabilityReport(state: PhoneState): Reply {
  return { status: 200, body: pushReliability(state.db) }
}

/**
 * Stores the APNs token of the native app (#1176) against the enrolled device whose session made
 * the request. A passkey session is refused: only a device credential has a token to register.
 * The answer is the token's id, never the token.
 */
export async function registerApns(
  state: PhoneState,
  request: GateRequest,
  now: Clock
): Promise<Reply> {
  if (!state.apns)
    return apiError(503, "unavailable", "native push is not configured")
  const credentialId = sessionCredential(
    state.db,
    sessionToken(request.headers.cookie),
    now
  )
  if (credentialId === undefined)
    return apiError(401, "unauthenticated", "no session")
  if (!isLiveDevice(state.db, credentialId))
    return apiError(
      403,
      "forbidden",
      "only an enrolled device registers a token"
    )
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateApnsRegistration(body.value)
  if (!checked.ok) return invalid("an APNs registration", checked.errors)
  const id = registerApnsToken(
    state.db,
    credentialId,
    checked.value.token.toLowerCase()
  )
  return { status: 201, body: { id } }
}
