import {
  validateGateAccessInForce,
  validateGateApiError,
  validateGateInferenceCapabilities,
  validateGateOutsideReply,
} from "@eido/schemas"
import type {
  GateAccessInForce,
  GateInferenceCapabilities,
  GateOutsideReply,
  GateOutsideRequest,
} from "@eido/schemas"
import { GateRequestError, call, expect } from "../client"
import type { IntentClientOptions } from "../client"

// Core's way to an AI outside eido (ADR 0012): which providers can answer, and one question. Core
// sends the items it wants read and who should read them; the gate decides, hides, and holds the key.

/**
 * An outside call the gate refused or could not complete. `reason` is the gate's reason
 * (`not_open`, `no_key`, `sensitive`, `vendor_error`, `timeout`, ...); `code` is
 * `remote_refused` when the gate sent nothing and `remote_failed` when the vendor did not
 * answer correctly. Other failures (a bad request, an unreachable gate) are the usual
 * GateRequestError and GateUnavailableError.
 */
export class RemoteInferenceError extends GateRequestError {
  readonly reason: string
  // Plain fields, not parameter properties: Node runs this file with type stripping only.
  constructor(status: number, code: string, reason: string, message: string) {
    super(status, code, message)
    this.reason = reason
  }
}

export type InferenceClient = {
  /** The access rules in force, to gather only what they could open. The gate decides again. */
  rules: () => Promise<GateAccessInForce>
  /** Which providers have a key and a model. */
  capabilities: () => Promise<GateInferenceCapabilities>
  /**
   * One question to one reader; rejects for a refusal or a failure. `signal` drops the request: the
   * gate then sends nothing it has not sent, and ends what it has.
   */
  outside: (
    request: GateOutsideRequest,
    options?: { signal?: AbortSignal | undefined }
  ) => Promise<GateOutsideReply>
}

/**
 * The default limit is above the 90 s the gate gives a whole call, so the client never gives up on
 * one that the gate is still making.
 */
const REMOTE_TIMEOUT_MS = 150_000

/** A client for the rules, the providers and the outside call on the gate's data-plane listener at `socketPath`. */
export function createInferenceClient(
  options: IntentClientOptions
): InferenceClient {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? REMOTE_TIMEOUT_MS,
  }
  return {
    rules: async () =>
      expect(
        await call(resolved, "GET", "/access/rules"),
        [200],
        validateGateAccessInForce,
        "GateAccessInForce"
      ),
    capabilities: async () =>
      expect(
        await call(resolved, "GET", "/inference/capabilities"),
        [200],
        validateGateInferenceCapabilities,
        "GateInferenceCapabilities"
      ),
    outside: async (request, { signal } = {}) => {
      const answer = await call(
        signal === undefined ? resolved : { ...resolved, signal },
        "POST",
        "/inference/outside",
        request
      )
      if (answer.status !== 200) {
        const error = validateGateApiError(answer.body)
        if (
          error.ok &&
          (error.value.code === "remote_refused" ||
            error.value.code === "remote_failed")
        )
          throw new RemoteInferenceError(
            answer.status,
            error.value.code,
            error.value.reason,
            error.value.message
          )
      }
      return expect(answer, [200], validateGateOutsideReply, "GateOutsideReply")
    },
  }
}
