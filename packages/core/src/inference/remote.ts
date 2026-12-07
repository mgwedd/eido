import type {
  GateInferenceRemoteReply,
  GateInferenceRemoteRequest,
  GateInferenceRoutes,
} from "@eido/schemas"
import { estimateTokens } from "./budget"
import type {
  CompleteOptions,
  InferenceRequest,
  InferenceResult,
  ModelClient,
} from "./types"

// The remote provider (ADR 0012, decisions 5 and 8). Core never calls a vendor and holds no key:
// it sends the gate `POST /inference/remote` and the gate checks the kind, the signed bucket,
// size, rate and sensitivity before it calls the vendor. This client is core's half of the deny:
// a request that could carry fenced material is refused before it is serialised.

/**
 * The part of the gate's inference client (`createInferenceClient`, #1056) that core uses. A
 * structural type so the router and this provider are tested with fakes and never import the
 * gate's internals.
 */
export interface InferenceGate {
  /** The approved bucket list, read fresh; the gate's data-plane `GET /inference/routes`. */
  routes(): Promise<GateInferenceRoutes>
  /** One remote model call; the gate's data-plane `POST /inference/remote`. */
  remote(
    request: GateInferenceRemoteRequest,
    opts?: CompleteOptions
  ): Promise<GateInferenceRemoteReply>
}

/**
 * Why the remote provider refused a request before sending it:
 * - `fenced-material`: a message holds a `PromptPart` array (#281), which can hold connector material.
 * - `tools`: tool definitions, which vendor requests here do not carry.
 * - `token-probabilities`: only the local server returns them.
 * - `tool-message`: a `tool` role message; the gate accepts `user` and `assistant` only.
 */
export type RemoteRefusalReason =
  "fenced-material" | "tools" | "token-probabilities" | "tool-message"

/** The remote provider refused a request and sent nothing. The router runs it locally. */
export class RemoteRequestRefusedError extends Error {
  readonly reason: RemoteRefusalReason

  constructor(reason: RemoteRefusalReason) {
    super(`remote inference refused the request: ${reason}`)
    this.name = "RemoteRequestRefusedError"
    this.reason = reason
  }
}

/**
 * The gate request for `req`, or a `RemoteRequestRefusedError`. Every message must be a plain
 * string: an array of parts is refused even when each part is text, because a block is only
 * known by its type and vendor APIs take strings, so the token-level fence cannot protect it.
 */
export function toRemoteRequest(
  req: InferenceRequest
): GateInferenceRemoteRequest {
  if (req.tools !== undefined && req.tools.length > 0) {
    throw new RemoteRequestRefusedError("tools")
  }
  if (req.includeTokenProbabilities === true) {
    throw new RemoteRequestRefusedError("token-probabilities")
  }
  const messages: GateInferenceRemoteRequest["messages"] = []
  for (const message of req.messages) {
    if (typeof message.content !== "string") {
      throw new RemoteRequestRefusedError("fenced-material")
    }
    if (message.role === "tool") {
      throw new RemoteRequestRefusedError("tool-message")
    }
    messages.push({ role: message.role, content: message.content })
  }
  return {
    kind: req.kind,
    system: req.system,
    messages,
    ...(req.jsonSchema === undefined ? {} : { jsonSchema: req.jsonSchema }),
    ...(req.maxTokens === undefined ? {} : { maxTokens: req.maxTokens }),
  }
}

/**
 * A `ModelClient` that answers through the gate. The reply is model output: the caller parses it
 * with its own schema, as it does a local reply. The gate's reply carries no finish reason, so
 * a reply that used the whole `maxTokens` is reported as `length` and the caller's existing
 * handling of a cut-off reply applies.
 */
export function createRemoteClient(
  gate: Pick<InferenceGate, "remote">
): ModelClient {
  return {
    async complete(req, opts) {
      const request = toRemoteRequest(req)
      const reply = await gate.remote(request, opts)
      return resultOf(request, reply)
    },
  }
}

function resultOf(
  request: GateInferenceRemoteRequest,
  reply: GateInferenceRemoteReply
): InferenceResult {
  const promptText = [
    request.system,
    ...request.messages.map((message) => message.content),
  ].join("")
  return {
    text: reply.text,
    estimatedPromptTokens: estimateTokens(promptText),
    reportedPromptTokens: reply.inputTokens,
    truncationSuspected: false,
    finishReason:
      request.maxTokens !== undefined && reply.outputTokens >= request.maxTokens
        ? "length"
        : "stop",
  }
}
