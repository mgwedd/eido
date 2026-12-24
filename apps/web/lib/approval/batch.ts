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
} from "@eido/schemas"
import { getEnrolledPasskey } from "@/lib/auth/passkey"
import { buildBatchChallenge } from "@/lib/approval/challenge"
import {
  prepareApproval,
  strengthOf,
  tapApproval,
  toAssertion,
  verifyPayload,
  type ApprovalFailure,
} from "@/lib/approval/sign"
import { tracedFetch } from "@/lib/traced-fetch"

export const BATCH_MIN = 2
export const BATCH_MAX = 10

const BATCH_URL = "/api/gate/approvals/batch/decision"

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
  | {
      status: "approved"
      result: Pick<GateBatchDecisionResult, "items">
      /** A tapped batch that stopped part way: this one and those after it still wait. */
      stopped?: { intentId: string; message: string }
    }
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

/**
 * Signs the prepared items with one passkey prompt and sends the batch. Every payload is hashed
 * again first and the challenge is built from those local hashes, so a payload that no longer
 * matches is refused before the passkey is touched.
 */
export async function signBatch(
  unverified: readonly GatePrepareApproval[],
  signal?: AbortSignal
): Promise<BatchOutcome> {
  const items: GatePrepareApproval[] = []
  for (const item of unverified) {
    const verified = await verifyPayload(item)
    if (verified === undefined)
      return { status: "payload_changed", intentId: item.intentId }
    items.push(verified)
  }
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

  const body: GateBatchDecisionRequest = {
    items: items.map(({ intentId, nonce }) => ({
      intentId,
      nonce,
    })),
    assertion,
  }
  try {
    const response = await tracedFetch(BATCH_URL, {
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

/** One signature covers the batch unless every step in it needs only a tap. */
export const batchStrength = (
  items: readonly GatePrepareApproval[]
): AccessConfirm =>
  items.every((item) => strengthOf(item) === "tap") ? "tap" : "passkey"

/**
 * Approves steps that each need only a tap, one after another in the order shown. It stops at the
 * first one the gate does not take, so nothing runs past a refusal the owner has not seen.
 */
export async function tapBatch(
  items: readonly GatePrepareApproval[]
): Promise<BatchOutcome> {
  const done: GateBatchDecisionResult["items"] = []
  for (const item of items) {
    const result = await tapApproval(item)
    if (result.ok) {
      const { execution } = result.value
      done.push({
        intentId: item.intentId,
        ...(execution === undefined ? {} : { execution }),
      })
      continue
    }
    const { code, message } = result.error
    if (code === "unauthenticated") return { status: "unauthenticated" }
    if (done.length > 0)
      return {
        status: "approved",
        result: { items: done },
        stopped: { intentId: item.intentId, message },
      }
    if (code === "payload_changed")
      return { status: "payload_changed", intentId: item.intentId }
    // No answer came back: the step may have run.
    return code === "network" || code === "invalid_response"
      ? { status: "unconfirmed" }
      : { status: "refused", intentId: item.intentId }
  }
  return { status: "approved", result: { items: done } }
}
