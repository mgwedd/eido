// Approving several waiting proposals with one passkey. The gate decides what may be batched and
// checks every item again when the signature arrives; this module prepares each item, recomputes
// each payload hash on the device and signs the one challenge that covers them all.
import {
  validateGateApiError,
  validateGateBatchDecisionResult,
  type AccessConfirm,
  type GateApiError,
  type GateBatchDecisionRequest,
  type GateBatchDecisionResult,
  type GatePrepareApproval,
  type GateTapDecisionRequest,
} from "@eido/schemas"
import { getEnrolledPasskey } from "@/lib/auth/passkey"
import { buildBatchChallenge } from "@/lib/approval/challenge"
import {
  prepareApproval,
  strengthOf,
  toAssertion,
  verifyPayload,
  type ApprovalFailure,
} from "@/lib/approval/sign"
import { tracedFetch } from "@/lib/traced-fetch"

export const BATCH_MIN = 2
/** The most one passkey approves together, and the most one tap does. */
export const BATCH_MAX = 10
export const TAP_MAX = 50

const BATCH_URL = "/api/gate/approvals/batch/decision"
const TAP_URL = "/api/gate/intents/tap"

export type BatchReason = Extract<
  GateApiError,
  { code: "batch_refused" }
>["reason"]

export type BatchPrepared =
  | { ok: true; items: GatePrepareApproval[] }
  | { ok: false; intentId: string; error: ApprovalFailure }

/**
 * Prepares each item in the order shown, through the same route a single approval uses, so each
 * gets its own fresh nonce and its payload hash is recomputed here. Stops at the first failure.
 */
export async function prepareBatch(
  intentIds: readonly string[],
  signal?: AbortSignal
): Promise<BatchPrepared> {
  const items: GatePrepareApproval[] = []
  for (const intentId of intentIds) {
    const result = await prepareApproval(intentId, signal)
    if (!result.ok) return { ok: false, intentId, error: result.error }
    if (result.value.intentId !== intentId)
      return {
        ok: false,
        intentId,
        error: {
          code: "invalid_response",
          message: "The gate answered for a different proposal.",
        },
      }
    items.push(result.value)
  }
  return { ok: true, items }
}

export type BatchOutcome =
  | { status: "approved"; result: Pick<GateBatchDecisionResult, "items"> }
  /** The gate said no: nothing in the batch was approved. */
  | { status: "refused"; reason?: BatchReason; intentId?: string }
  /** The device did not send an approval. */
  | { status: "cancelled" }
  | { status: "payload_changed"; intentId: string }
  | { status: "unauthenticated" }
  /** The approval was sent and no readable answer came back: it may or may not have been taken. */
  | { status: "unconfirmed" }

async function refusal(response: Response): Promise<BatchOutcome> {
  if (response.status === 401) return { status: "unauthenticated" }
  // A 5xx says nothing about whether the approval was committed before the failure.
  if (response.status >= 500) return { status: "unconfirmed" }
  if (response.status === 404) return { status: "refused", reason: "not_found" }
  try {
    const parsed = validateGateApiError(await response.json())
    if (parsed.ok && parsed.value.code === "batch_refused")
      return {
        status: "refused",
        reason: parsed.value.reason,
        intentId: parsed.value.intentId,
      }
  } catch {
    // A 4xx that is not JSON is still a refusal.
  }
  return { status: "refused" }
}

/** Every payload hashed again on this device, or the first that is not what its hash says. */
async function verifyAll(
  unverified: readonly GatePrepareApproval[]
): Promise<
  { ok: true; items: GatePrepareApproval[] } | { ok: false; intentId: string }
> {
  const items: GatePrepareApproval[] = []
  for (const item of unverified) {
    const verified = await verifyPayload(item)
    if (verified === undefined) return { ok: false, intentId: item.intentId }
    items.push(verified)
  }
  return { ok: true, items }
}

/** Posts one decision over several proposals: the gate approves all of them or none. */
async function decide(
  url: string,
  body: GateBatchDecisionRequest | GateTapDecisionRequest,
  signal?: AbortSignal
): Promise<BatchOutcome> {
  try {
    const response = await tracedFetch(url, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    })
    if (!response.ok) return await refusal(response)
    const parsed = validateGateBatchDecisionResult(await response.json())
    return parsed.ok
      ? { status: "approved", result: parsed.value }
      : { status: "unconfirmed" }
  } catch {
    return { status: "unconfirmed" }
  }
}

/**
 * Signs the prepared items with one passkey prompt and sends the batch. Every payload is hashed
 * again first and the challenge is built from those local hashes, so a payload that no longer
 * matches is refused before the passkey is touched.
 */
export async function signBatch(
  unverified: readonly GatePrepareApproval[],
  signal?: AbortSignal
): Promise<BatchOutcome> {
  const verified = await verifyAll(unverified)
  if (!verified.ok)
    return { status: "payload_changed", intentId: verified.intentId }
  const { items } = verified
  const challenge = await buildBatchChallenge(items)
  let credential: Credential | null
  try {
    credential = await getEnrolledPasskey({
      publicKey: {
        challenge: challenge.buffer as ArrayBuffer,
        rpId: window.location.hostname,
        userVerification: "required",
        timeout: 60_000,
      },
      signal,
    })
  } catch {
    return { status: "cancelled" }
  }
  const assertion =
    credential instanceof PublicKeyCredential
      ? toAssertion(credential)
      : undefined
  if (assertion === undefined) return { status: "cancelled" }

  return decide(
    BATCH_URL,
    {
      items: items.map(({ intentId, nonce }) => ({ intentId, nonce })),
      assertion,
    },
    signal
  )
}

/** One signature covers the batch unless every step in it needs only a tap. */
export const batchStrength = (
  items: readonly GatePrepareApproval[]
): AccessConfirm =>
  items.every((item) => strengthOf(item) === "tap") ? "tap" : "passkey"

/**
 * Approves steps that each need only a tap, all of them with one. Each names the hash of the
 * payload that was on screen, so the gate approves what the owner looked at or nothing at all.
 */
export async function tapBatch(
  unverified: readonly GatePrepareApproval[]
): Promise<BatchOutcome> {
  const verified = await verifyAll(unverified)
  if (!verified.ok)
    return { status: "payload_changed", intentId: verified.intentId }
  return decide(TAP_URL, {
    items: verified.items.map(({ intentId, payloadHash }) => ({
      intentId,
      payloadHash,
    })),
  })
}
