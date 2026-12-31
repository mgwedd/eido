import { getEnrolledPasskey } from "@/lib/auth/passkey"
import { tracedFetch } from "@/lib/traced-fetch"
import {
  manifestFacts,
  validateConnectorManifest,
  validateGateApiError,
  validateGateRepinPrepared,
  validateGateRepinResult,
  type GateRepinPrepare,
  type GateRepinPrepared,
  type GateRepinRequest,
} from "@eido/schemas"
import { fromBase64url, toBase64url } from "@/lib/approval/challenge"
import {
  authenticatorCopy,
  currentAuthenticatorLabel,
} from "@/lib/authenticator"
import { hashPayloadText } from "@/lib/approval/canonical"
import { toAssertion } from "@/lib/approval/sign"
import type { UpdatableConnector } from "@/lib/connectors"

/** What a re-pin attempt came to: pinned, a session that expired (401), or a message to show. */
export type RepinOutcome =
  | { ok: true }
  | { ok: false; expired: true }
  | {
      ok: false
      expired?: undefined
      message: string
      /** The setup is no longer the one the page listed, so it has to be listed again. */
      stale?: true
    }

/** Everything that would change, as the page lists it, and the manifest it is true of. */
export type ListedUpdate = UpdatableConnector["update"]

const MESSAGES = {
  network: "No answer from your Mac. Nothing was changed.",
  unreadable: "eido's answer could not be read. Nothing was changed.",
  mismatch:
    "eido prepared something else than what is shown. Nothing was signed.",
  refused: "eido did not take the approval. Nothing was changed.",
  stale: "Changed. This is how it is now. Nothing was signed.",
  late: "That waited too long to be signed, or it changed since. This is how it is now. Nothing was changed.",
  unavailable: "This cannot be approved right now. Nothing was changed.",
} as const

const encoder = new TextEncoder()

const fail = (message: string): RepinOutcome => ({ ok: false, message })

const cancelledMessage = () =>
  `${authenticatorCopy(currentAuthenticatorLabel()).subject} did not complete. Nothing was changed.`

const repinUrl = (connector: string) =>
  `/api/gate/connector-settings/${encodeURIComponent(connector)}/repin`

async function post(
  url: string,
  body: unknown,
  signal?: AbortSignal
): Promise<
  | { ok: true; json: unknown }
  | { ok: false; outcome: RepinOutcome; status?: number }
> {
  let response: Response
  try {
    response = await tracedFetch(url, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    })
  } catch {
    return { ok: false, outcome: fail(MESSAGES.network) }
  }
  if (response.status === 401)
    return { ok: false, outcome: { ok: false, expired: true } }
  let json: unknown
  try {
    json = await response.json()
  } catch {
    return {
      ok: false,
      outcome: fail(response.ok ? MESSAGES.unreadable : MESSAGES.unavailable),
      status: response.status,
    }
  }
  if (response.ok) return { ok: true, json }
  const error = validateGateApiError(json)
  if (error.ok && error.value.code === "stale")
    return {
      ok: false,
      status: response.status,
      outcome: { ok: false, stale: true, message: MESSAGES.stale },
    }
  return {
    ok: false,
    status: response.status,
    outcome: fail(
      error.ok && response.status !== 403
        ? `This cannot be approved: ${error.value.message}. Nothing was changed.`
        : MESSAGES.refused
    ),
  }
}

/** Everything a manifest payload allows, a line each, or undefined if it is not this connector's. */
function payloadFacts(payload: string, connector: string) {
  try {
    const checked = validateConnectorManifest(JSON.parse(payload))
    return checked.ok && checked.value.name === connector
      ? new Set(manifestFacts(checked.value))
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Recomputes on this device what the gate should have prepared for this connector and returns the
 * challenge to sign, or undefined when the card binds anything else: the payload must be the
 * manifest whose changes the page listed, by its hash, with every added line and none of the
 * removed ones, and the challenge must be the control-ceremony hash over those values.
 */
async function checkedRepinChallenge(
  connector: string,
  shown: ListedUpdate,
  prepared: GateRepinPrepared
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const hash = await hashPayloadText(prepared.payload)
  const facts = payloadFacts(prepared.payload, connector)
  if (
    hash !== shown.manifestHash ||
    hash !== prepared.payloadHash ||
    prepared.target !== connector ||
    facts === undefined ||
    !shown.added.every((fact) => facts.has(fact)) ||
    shown.removed.some((fact) => facts.has(fact))
  )
    return undefined
  const challenge = toBase64url(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        encoder.encode(
          JSON.stringify([
            "eido.control.v1",
            "manifest.pin",
            connector,
            prepared.id,
            hash,
            prepared.nonce,
          ])
        )
      )
    )
  )
  return challenge === prepared.challenge
    ? new Uint8Array(fromBase64url(challenge))
    : undefined
}

/**
 * Starts a `manifest.pin` control approval for a connector that drifted, or that has a newer
 * reviewed manifest, and signs it with the device passkey. The gate changes the pin only when it
 * verifies that signature; any refusal, cancelled prompt or mismatch leaves the old pin and the
 * connector as they were.
 */
export async function repinConnector(
  connector: string,
  shown: ListedUpdate,
  signal?: AbortSignal
): Promise<RepinOutcome> {
  const asked: GateRepinPrepare = { manifestHash: shown.manifestHash }
  const prepare = await post(repinUrl(connector), asked, signal)
  if (!prepare.ok) return prepare.outcome
  const prepared = validateGateRepinPrepared(prepare.json)
  if (!prepared.ok) return fail(MESSAGES.unreadable)
  const challenge = await checkedRepinChallenge(
    connector,
    shown,
    prepared.value
  )
  if (challenge === undefined) return fail(MESSAGES.mismatch)

  let credential: Credential | null
  try {
    credential = await getEnrolledPasskey({
      publicKey: {
        challenge: challenge.buffer,
        rpId: window.location.hostname,
        userVerification: "required",
        timeout: 60_000,
      },
      signal,
    })
  } catch {
    return fail(cancelledMessage())
  }
  const assertion =
    credential instanceof PublicKeyCredential
      ? toAssertion(credential)
      : undefined
  if (assertion === undefined) return fail(cancelledMessage())

  const request: GateRepinRequest = {
    id: prepared.value.id,
    nonce: prepared.value.nonce,
    assertion,
  }
  const decided = await post(`${repinUrl(connector)}/decision`, request, signal)
  if (!decided.ok)
    return "stale" in decided.outcome
      ? { ...decided.outcome, message: MESSAGES.late }
      : decided.outcome
  const result = validateGateRepinResult(decided.json)
  return result.ok &&
    result.value.connector === connector &&
    result.value.manifestHash === prepared.value.payloadHash
    ? { ok: true }
    : fail(MESSAGES.unreadable)
}
