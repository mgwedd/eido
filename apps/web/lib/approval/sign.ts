import { getEnrolledPasskey } from "@/lib/auth/passkey"
import { READ_LIMIT_MS, tracedFetch } from "@/lib/traced-fetch"
import {
  confirmFor,
  validateGateApiError,
  validateGateDecisionResult,
  validateGatePrepareApproval,
  type AccessConfirm,
  type GateApiError,
  type GateDecisionRequest,
  type GateDecisionResult,
  type GatePrepareApproval,
  type GateTapRequest,
  type GateWebAuthnAssertion,
} from "@eido/schemas"
import { buildChallenge, toBase64url } from "@/lib/approval/challenge"
import {
  authenticatorCopy,
  currentAuthenticatorLabel,
} from "@/lib/authenticator"
import { hashPayloadText } from "@/lib/approval/canonical"

const APPROVALS_URL = "/api/gate/approvals"
const INTENTS_URL = "/api/gate/intents"

/** Why an approval step failed: a code the gate sent, or one raised on the device. */
export type ApprovalFailure = {
  code:
    | GateApiError["code"]
    | "network"
    | "invalid_response"
    | "cancelled"
    | "payload_changed"
    /** The gate now holds another payload than the one that was on screen. */
    | "changed"
  message: string
}

export type ApprovalResult<T> =
  { ok: true; value: T } | { ok: false; error: ApprovalFailure }

function failure<T>(
  code: ApprovalFailure["code"],
  message: string
): ApprovalResult<T> {
  return { ok: false, error: { code, message } }
}

const CHANGED = failure<never>(
  "changed",
  "It changed since you read it, so it still waits."
)

async function refusal<T>(response: Response): Promise<ApprovalResult<T>> {
  try {
    const parsed = validateGateApiError(await response.json())
    if (parsed.ok)
      return parsed.value.code === "batch_refused" &&
        parsed.value.reason === "changed"
        ? CHANGED
        : failure(parsed.value.code, parsed.value.message)
  } catch {
    // Not JSON: fall through to the generic failure.
  }
  return failure(
    "invalid_response",
    `eido could not do this (${String(response.status)}).`
  )
}

const PAYLOAD_CHANGED =
  "This does not match what eido stored. Nothing was approved."

/**
 * Recomputes the payload hash on this device (RFC 8785 canonical JSON, SHA-256) and returns the
 * approval carrying that hash, or undefined when it differs from the gate's `payloadHash`.
 */
export async function verifyPayload(
  prepared: GatePrepareApproval
): Promise<GatePrepareApproval | undefined> {
  const local = await hashPayloadText(prepared.payload)
  return local !== undefined && local === prepared.payloadHash
    ? { ...prepared, payloadHash: local }
    : undefined
}

async function askPrepared(
  url: string,
  signal?: AbortSignal,
  limitMs?: number
): Promise<ApprovalResult<GatePrepareApproval>> {
  let response: Response
  try {
    response = await tracedFetch(
      url,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: "{}",
        signal,
      },
      limitMs
    )
  } catch {
    return failure("network", "No connection to your Mac.")
  }
  if (!response.ok) return refusal(response)
  try {
    const parsed = validateGatePrepareApproval(await response.json())
    if (!parsed.ok)
      return failure("invalid_response", "eido’s answer could not be read.")
    const verified = await verifyPayload(parsed.value)
    return verified === undefined
      ? failure("payload_changed", PAYLOAD_CHANGED)
      : { ok: true, value: verified }
  } catch {
    return failure("invalid_response", "eido’s answer could not be read.")
  }
}

/**
 * Asks the gate to prepare an intent for approval: the stored payload, its hash and a fresh
 * single-use nonce. The hash is recomputed here over the payload as received; when it differs
 * from the gate's the result is a `payload_changed` failure and no approval is offered. Every call replaces the previous nonce, so sign over the latest result.
 */
export const prepareApproval = (
  intentId: string,
  signal?: AbortSignal
): Promise<ApprovalResult<GatePrepareApproval>> =>
  askPrepared(
    `${APPROVALS_URL}/${encodeURIComponent(intentId)}/nonce`,
    signal,
    READ_LIMIT_MS
  )

/** Puts a lapsed change up again as a new proposal, which waits for approval like any other. */
export const proposeAgain = (
  intentId: string
): Promise<ApprovalResult<GatePrepareApproval>> =>
  askPrepared(`${APPROVALS_URL}/${encodeURIComponent(intentId)}/again`)

/** The proposal no longer waits: it was decided, or its time was up. Its history says which. */
export const isOver = (code: string): boolean =>
  code === "already_decided" || code === "lapsed"

const cancelledMessage = () =>
  `${authenticatorCopy(currentAuthenticatorLabel()).subject} did not complete.`

/** The options for the passkey prompt: verification is required, the challenge is built here. */
export async function assertionOptions(
  prepared: Pick<GatePrepareApproval, "payloadHash" | "intentId" | "nonce">,
  rpId: string
): Promise<CredentialRequestOptions> {
  const challenge = await buildChallenge(prepared)
  return {
    publicKey: {
      challenge: challenge.buffer as ArrayBuffer,
      rpId,
      userVerification: "required",
      timeout: 60_000,
    },
  }
}

export function toAssertion(
  credential: PublicKeyCredential
): GateWebAuthnAssertion | undefined {
  const response = credential.response
  if (!(response instanceof AuthenticatorAssertionResponse)) return undefined
  return {
    credentialId: toBase64url(credential.rawId),
    authenticatorData: toBase64url(response.authenticatorData),
    clientDataJSON: toBase64url(response.clientDataJSON),
    signature: toBase64url(response.signature),
  }
}

/**
 * Signs a prepared intent with the device passkey and sends the approval to the gate.
 * The nonce sent is the one in `prepared`, the one the assertion was signed over. The payload
 * is hashed again first and the challenge is built from that local hash; a payload that no
 * longer matches its hash is refused before the passkey is touched.
 */
export async function signApproval(
  unverified: GatePrepareApproval,
  signal?: AbortSignal
): Promise<ApprovalResult<GateDecisionResult>> {
  const prepared = await verifyPayload(unverified)
  if (prepared === undefined) return failure("payload_changed", PAYLOAD_CHANGED)
  let credential: Credential | null
  try {
    credential = await getEnrolledPasskey({
      ...(await assertionOptions(prepared, window.location.hostname)),
      signal,
    })
  } catch {
    return failure("cancelled", cancelledMessage())
  }
  const assertion =
    credential instanceof PublicKeyCredential
      ? toAssertion(credential)
      : undefined
  if (assertion === undefined) return failure("cancelled", cancelledMessage())

  const body: GateDecisionRequest = {
    intentId: prepared.intentId,
    decision: "approved",
    nonce: prepared.nonce,
    assertion,
  }
  return sendDecision(
    `${APPROVALS_URL}/${encodeURIComponent(prepared.intentId)}/decision`,
    body,
    signal
  )
}

/** It was sent, and what came of it is not known. */
const UNCONFIRMED =
  "No answer from your Mac, so this may or may not be approved. Nothing runs twice."

/** Posts one approval and reads how it ended. */
async function sendDecision(
  url: string,
  body: unknown,
  signal: AbortSignal | undefined
): Promise<ApprovalResult<GateDecisionResult>> {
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
    return failure("network", UNCONFIRMED)
  }
  if (!response.ok) return refusal(response)
  try {
    const parsed = validateGateDecisionResult(await response.json())
    return parsed.ok
      ? { ok: true, value: parsed.value }
      : failure("invalid_response", UNCONFIRMED)
  } catch {
    return failure("invalid_response", UNCONFIRMED)
  }
}

/**
 * What a tap does, said beside the button before it is pressed. eido takes back everything a tap
 * approves but a draft, which it cannot remove from the mailbox without the passkey.
 */
export function tapEffect(kinds: readonly string[]): string {
  const drafts = kinds.filter((kind) => kind === "email.draft").length
  const undo = drafts === kinds.length ? "" : " You can undo it after."
  const mail =
    drafts === 0
      ? ""
      : drafts === 1
        ? " The draft stays until you delete it in your mail."
        : " Drafts stay until you delete them in your mail."
  return `Takes effect at once.${undo}${mail}`
}

type WaitingStep = Pick<GatePrepareApproval, "kind" | "injection"> &
  Partial<Pick<GatePrepareApproval, "confirm" | "editedFrom">>

/**
 * How this waiting step is confirmed. The gate says so with every step it lists or prepares; from
 * one that does not say, it is worked out here the way the gate does.
 */
export const strengthOf = (step: WaitingStep): AccessConfirm =>
  step.confirm ??
  (step.editedFrom === undefined ? confirmed(step) : strengthOnceEdited(step))

const confirmed = ({ kind, injection }: WaitingStep): AccessConfirm =>
  confirmFor(kind, injection !== undefined)

/**
 * How a step is confirmed once the owner changed its words: with the passkey, but for their own
 * to-dos and a draft in their own mail, which nobody else sees.
 */
export const strengthOnceEdited = (step: WaitingStep): AccessConfirm =>
  step.kind.startsWith("things.") || step.kind === "email.draft"
    ? confirmed(step)
    : "passkey"

/**
 * Approves a step that nobody else is told about, on a tap (ADR 0023). The payload is hashed on
 * this device first, and that hash goes along: the gate approves what the owner looked at or
 * nothing at all. It works out the strength again and refuses a tap where it wants a signature.
 */
export async function tapApproval(
  unverified: GatePrepareApproval,
  signal?: AbortSignal
): Promise<ApprovalResult<GateDecisionResult>> {
  const prepared = await verifyPayload(unverified)
  if (prepared === undefined) return failure("payload_changed", PAYLOAD_CHANGED)
  const body: GateTapRequest = { payloadHash: prepared.payloadHash }
  return sendDecision(
    `${INTENTS_URL}/${encodeURIComponent(prepared.intentId)}/tap`,
    body,
    signal
  )
}

/** Whether the gate still holds what was on screen, without approving anything. */
export async function stillAsShown(
  shown: GatePrepareApproval
): Promise<ApprovalResult<GatePrepareApproval>> {
  const held = await prepareApproval(shown.intentId)
  return held.ok && held.value.payloadHash !== shown.payloadHash
    ? CHANGED
    : held
}

/** Closes the question about a field eido read, once the answer was kept. No passkey. */
export function confirmAnswer(
  shown: GatePrepareApproval
): Promise<ApprovalResult<GateDecisionResult>> {
  const { intentId, payloadHash } = shown
  const body: GateDecisionRequest = {
    intentId,
    decision: "approved",
    payloadHash,
  }
  return sendDecision(
    `${APPROVALS_URL}/${encodeURIComponent(intentId)}/decision`,
    body,
    undefined
  )
}
