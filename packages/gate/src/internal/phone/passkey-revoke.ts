import {
  validateGatePasskeyRevokeRequest,
  validateGatePasskeyRevokeSignedRequest,
} from "@eido/schemas"
import type { GatePasskeyList, GatePasskeyRevokePrepared } from "@eido/schemas"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { listPasskeys } from "../credentials"
import { preparePasskeyRevoke, revokeSignedPasskey } from "../passkey-revoke"
import type { RevokeRefusal } from "../passkey-revoke"
import {
  clearGateSessionCookie,
  clearWebSessionCookie,
  logoutSession,
  sessionCredential,
  sessionToken,
} from "../sessions"
import type { Clock, Elevations } from "../sessions"
import { invalid, jsonBody } from "./shared"
import type { PhoneState } from "./types"

function refusal(code: Exclude<RevokeRefusal, "verification_failed">): Reply {
  switch (code) {
    case "unknown_credential":
      return apiError(404, "not_found", "no passkey has this fingerprint")
    case "already_revoked":
      return apiError(409, "already_decided", "the passkey is already revoked")
    case "last_passkey":
      return apiError(
        409,
        "forbidden",
        "the last passkey can only be revoked on the Mac"
      )
  }
}

export async function passkeyRevokePrepareRoute(
  state: PhoneState,
  request: GateRequest
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGatePasskeyRevokeRequest(body.value)
  if (!checked.ok) return invalid("a passkey revoke request", checked.errors)
  const result = preparePasskeyRevoke(state.db, checked.value.fingerprint)
  if (!result.ok) return refusal(result.code)
  const { prepared } = result
  const reply: GatePasskeyRevokePrepared = {
    id: prepared.id,
    purpose: "policy.set",
    target: "credential",
    payload: prepared.payload,
    payloadHash: prepared.payloadHash,
    nonce: prepared.nonce,
    challenge: prepared.challenge,
  }
  return { status: 200, body: reply }
}

/**
 * Revokes under the owner's signed assertion and answers the updated list. Revoking the key that
 * opened this session ends the session, so the reply also clears its cookies.
 */
export async function passkeyRevokeRoute(
  state: PhoneState,
  request: GateRequest,
  elevations: Elevations,
  now: Clock
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGatePasskeyRevokeSignedRequest(body.value)
  if (!checked.ok) return invalid("a passkey revoke request", checked.errors)
  const token = sessionToken(request.headers.cookie)
  const current = sessionCredential(state.db, token, now)
  const result = revokeSignedPasskey(state.db, checked.value.fingerprint, {
    config: state.webAuthn,
    request: checked.value.approval,
  })
  if (!result.ok) {
    if (result.code === "stale") return apiError(409, "stale", result.message)
    return result.code === "verification_failed"
      ? apiError(403, "verification_failed", "passkey revoke refused")
      : refusal(result.code)
  }
  for (const [key, elevation] of elevations) {
    if (elevation.credentialId === result.credentialId) elevations.delete(key)
  }
  if (token === undefined || current !== result.credentialId) {
    const list: GatePasskeyList = { passkeys: listPasskeys(state.db, current) }
    return { status: 200, body: list }
  }
  logoutSession(state.db, elevations, token)
  const list: GatePasskeyList = { passkeys: listPasskeys(state.db) }
  return {
    status: 200,
    body: list,
    headers: {
      "set-cookie": [clearGateSessionCookie(), clearWebSessionCookie()],
    },
  }
}
