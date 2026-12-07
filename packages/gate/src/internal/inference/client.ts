import {
  validateGateApiError,
  validateGateInferenceRemoteReply,
  validateGateInferenceRoutes,
} from "@eido/schemas"
import type {
  GateInferenceRemoteReply,
  GateInferenceRemoteRequest,
  GateInferenceRoutes,
} from "@eido/schemas"
import { GateRequestError, call, expect } from "../client"
import type { IntentClientOptions } from "../client"

// Core's way to the remote inference proxy (#1056): the signed bucket list, and one remote call.
// Core sends plain strings and a task kind; the gate chooses the vendor and holds the key.

/**
 * A remote call the gate refused or could not complete. `reason` is the gate's reason
 * (`no_key`, `rate_limited`, `sensitive`, `vendor_error`, `timeout`, ...); `code` is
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
  /** The owner-signed bucket list the gate holds, or its unverified state. */
  routes: () => Promise<GateInferenceRoutes>
  /** One remote call; resolves only for a vendor reply, rejects for a refusal or failure. */
  remote: (
    request: GateInferenceRemoteRequest
  ) => Promise<GateInferenceRemoteReply>
}

/**
 * The default limit is above the gate's worst case, a Headroom attempt and then a direct one,
 * each up to the gate's 60 s vendor limit, so the client never gives up on a call the gate is
 * still making.
 */
const REMOTE_TIMEOUT_MS = 150_000

/** A client for the inference routes on the gate's data-plane listener at `socketPath`. */
export function createInferenceClient(
  options: IntentClientOptions
): InferenceClient {
  const resolved = {
    socketPath: options.socketPath,
    timeoutMs: options.timeoutMs ?? REMOTE_TIMEOUT_MS,
  }
  return {
    routes: async () =>
      expect(
        await call(resolved, "GET", "/inference/routes"),
        [200],
        validateGateInferenceRoutes,
        "GateInferenceRoutes"
      ),
    remote: async (request) => {
      const answer = await call(resolved, "POST", "/inference/remote", request)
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
      return expect(
        answer,
        [200],
        validateGateInferenceRemoteReply,
        "GateInferenceRemoteReply"
      )
    },
  }
}
