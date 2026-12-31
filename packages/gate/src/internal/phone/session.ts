import { validateGateLoginRequest } from "@eido/schemas"
import type {
  GateCredentialStatus,
  GateRecoveryWindow,
  GateLoginOptions,
  GateSession,
  GateWebSessionLive,
} from "@eido/schemas"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { pendingRecoveryWindow } from "../recovery"
import {
  beginLogin,
  clearGateSessionCookie,
  clearWebSessionCookie,
  elevatedUntil,
  getOrCreateWebSessionKeys,
  hasCredential,
  login,
  logoutSession,
  onlyRevokedCredentials,
  passkeyCredentialIds,
  sessionCookie,
  sessionExpiry,
  sessionKeyStands,
  sessionToken,
  stepUp,
  webSessionCookie,
  webSessionLive,
  webSessionToken,
} from "../sessions"
import type { Clock, Elevations } from "../sessions"
import { jsonBody, invalid } from "./shared"
import type { PhoneState } from "./types"

export function credentialStatus(
  state: PhoneState,
  request: GateRequest,
  now: Clock
): Reply {
  const token = sessionToken(request.headers.cookie)
  const expiry = sessionExpiry(state.db, token, now)
  const recovery: GateRecoveryWindow | undefined = pendingRecoveryWindow(
    state.db,
    now
  )
  const allowCredentials = passkeyCredentialIds(state.db)
  const status: GateCredentialStatus = {
    enrolled: hasCredential(state.db),
    revoked: onlyRevokedCredentials(state.db),
    sessionExpiresAt: expiry === undefined ? null : expiry.toISOString(),
    cookieKeyStands: sessionKeyStands(state.db, token),
    ...(recovery === undefined ? {} : { recovery }),
    ...(allowCredentials.length === 0 ? {} : { allowCredentials }),
  }
  return { status: 200, body: status }
}

/**
 * `GET /auth/web-session`: whether the session behind the caller's web session cookie still runs.
 * The web server asks before it serves a page, since the gate's own cookie never reaches it.
 */
export function webSessionStatus(
  state: PhoneState,
  request: GateRequest,
  now: Clock
): Reply {
  const token = webSessionToken(request.headers.cookie)
  const body: GateWebSessionLive = {
    live:
      token !== undefined &&
      webSessionLive(state.db, token, now, state.webSessionKeyPair),
  }
  return { status: 200, body }
}

export function loginOptions(state: PhoneState, now: Clock): Reply {
  const { challenge, expiresAt } = beginLogin(state.db, now)
  const allowCredentials = passkeyCredentialIds(state.db)
  const options: GateLoginOptions = {
    challenge,
    rpId: state.webAuthn.rpId,
    ...(allowCredentials.length === 0 ? {} : { allowCredentials }),
    expiresAt: expiresAt.toISOString(),
  }
  return { status: 200, body: options }
}

export async function stepUpRoute(
  state: PhoneState,
  request: GateRequest,
  elevations: Elevations,
  now: Clock
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateLoginRequest(body.value)
  if (!checked.ok) return invalid("a step-up request", checked.errors)
  const result = stepUp(
    state.db,
    state.webAuthn,
    elevations,
    sessionToken(request.headers.cookie),
    checked.value.assertion,
    now
  )
  if (!result.ok) {
    return apiError(403, "verification_failed", "the step-up was refused")
  }
  const elevated: GateSession = { expiresAt: result.until.toISOString() }
  return { status: 200, body: elevated }
}

export function stepUpStatus(
  state: PhoneState,
  request: GateRequest,
  elevations: Elevations,
  now: Clock
): Reply {
  const until = elevatedUntil(
    state.db,
    elevations,
    sessionToken(request.headers.cookie),
    now
  )
  return {
    status: 200,
    body: { expiresAt: until === undefined ? null : until.toISOString() },
  }
}

export async function loginRoute(
  state: PhoneState,
  request: GateRequest,
  now: Clock
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateLoginRequest(body.value)
  if (!checked.ok) return invalid("a login request", checked.errors)
  const keys = state.webSessionKeyPair ?? getOrCreateWebSessionKeys(state.db)
  const result = login(
    state.db,
    state.webAuthn,
    checked.value.assertion,
    now,
    keys
  )
  if (!result.ok) {
    return apiError(403, "verification_failed", "the login was refused")
  }
  const session: GateSession = { expiresAt: result.expiresAt.toISOString() }
  return {
    status: 200,
    body: session,
    headers: {
      "set-cookie": [
        sessionCookie(result.token),
        webSessionCookie(result.webSessionToken),
      ],
    },
  }
}

export async function logoutRoute(
  state: PhoneState,
  request: GateRequest,
  elevations: Elevations
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const token = sessionToken(request.headers.cookie)
  if (token !== undefined) {
    logoutSession(state.db, elevations, token)
  }
  return {
    status: 200,
    body: { ok: true },
    headers: {
      "set-cookie": [clearGateSessionCookie(), clearWebSessionCookie()],
    },
  }
}
