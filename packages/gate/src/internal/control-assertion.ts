import type { GateWebAuthnAssertion } from "@eido/schemas"
import { hashCanonicalString } from "./canonical"
import { controlChallenge } from "./control-ceremony"
import {
  assertionType,
  checkCeremony,
  fromBase64url,
  parseAuthenticatorData,
  parseClientData,
  verifyAssertionSignature,
} from "./webauthn"
import type { CeremonyFailure, WebAuthnConfig } from "./webauthn"

// The one check that says "the owner's device signed exactly this control change". The gate uses
// it at every signed change, and the stack supervisor uses it again before it installs an update
// (ADR 0024), so the two can never disagree about what a good signature is. It is pure: it reads no
// database, so its caller must refuse a revoked key, a used approval and a stale one itself.

/** The key that signed, as the `credentials` table stores it. */
export type ControlCredential = {
  /** SubjectPublicKeyInfo, DER, base64url. */
  publicKey: string
  /** The `kind` column: `device` for a device key, anything else is a passkey (ADR 0016). */
  kind: unknown
}

export type ControlAssertionFailure =
  "malformed" | CeremonyFailure | "wrong_challenge" | "bad_signature"

export type ControlAssertionResult =
  | { ok: true; signCount: number }
  | { ok: false; reason: ControlAssertionFailure }

/** The check over a payload hash and any control purpose. */
export function checkControlAssertion(input: {
  webAuthn: WebAuthnConfig
  purpose: string
  target: string
  payloadHash: string
  approvalId: string
  nonce: string
  assertion: GateWebAuthnAssertion
  credential: ControlCredential
}): ControlAssertionResult {
  const refuse = (reason: ControlAssertionFailure): ControlAssertionResult => ({
    ok: false,
    reason,
  })
  const { assertion, credential } = input
  const authBytes = fromBase64url(assertion.authenticatorData)
  const clientBytes = fromBase64url(assertion.clientDataJSON)
  const signature = fromBase64url(assertion.signature)
  const publicKey = fromBase64url(credential.publicKey)
  if (
    authBytes === undefined ||
    clientBytes === undefined ||
    signature === undefined ||
    publicKey === undefined ||
    fromBase64url(assertion.credentialId) === undefined
  )
    return refuse("malformed")
  const auth = parseAuthenticatorData(authBytes)
  const client = parseClientData(clientBytes)
  if (auth === undefined || client === undefined) return refuse("malformed")
  const failure = checkCeremony(
    input.webAuthn,
    assertionType(credential.kind),
    client,
    auth
  )
  if (failure !== undefined) return refuse(failure)
  if (
    client.challenge !==
    controlChallenge(
      input.purpose,
      input.target,
      input.approvalId,
      input.payloadHash,
      input.nonce
    )
  )
    return refuse("wrong_challenge")
  if (!verifyAssertionSignature(publicKey, authBytes, clientBytes, signature))
    return refuse("bad_signature")
  return { ok: true, signCount: auth.signCount }
}

/**
 * Verifies a signed `policy.set` ceremony from its parts, trusting none of them: it hashes the
 * payload and builds the challenge itself. `payload` is the canonical JSON text the owner's device
 * was shown.
 */
export function verifyControlAssertion(input: {
  webAuthn: WebAuthnConfig
  target: string
  payload: string
  approvalId: string
  nonce: string
  assertion: GateWebAuthnAssertion
  credential: ControlCredential
}): ControlAssertionResult {
  const { payload, ...rest } = input
  return checkControlAssertion({
    ...rest,
    purpose: "policy.set",
    payloadHash: hashCanonicalString(payload),
  })
}
