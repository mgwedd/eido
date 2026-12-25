import type {
  GateInferenceRemoteReply,
  GateInferenceRemoteRequest,
  GateInferenceRoutes,
  InferenceVendor,
} from "@eido/schemas"
import { estimateTokens } from "./budget"
import { newBoundary, renderContent } from "./fence"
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

/** Whether `req` is the one request that may carry material: a Proton mail summary. */
export const carriesProtonMail = (req: InferenceRequest): boolean =>
  req.kind === "digest.summarize" && req.origin?.source === "proton-mail"

/**
 * The gate request for `req`, or a `RemoteRequestRefusedError`. Every message must be a plain
 * string: an array of parts is refused even when each part is text, because a block is only
 * known by its type and vendor APIs take strings, so the token-level fence cannot protect it.
 * The one exception is a Proton mail summary (ADR 0012, Lumo amendment): its blocks are written
 * inside a fresh random boundary, as the local model reads them. A mail that talks the remote
 * model round can spoil only its own summary: the reply is parsed as summary lines and nothing
 * else, and no tool is offered.
 * `step` names which provider of the matching bucket answers (0 is its `provider`, n is
 * `escalateTo[n - 1]`); step 0 is left off the wire, where it is the default. `vendor` is the one
 * core found at that step: the gate matches again, and refuses when it finds another there.
 */
export function toRemoteRequest(
  req: InferenceRequest,
  vendor: InferenceVendor,
  step = 0
): GateInferenceRemoteRequest {
  if (req.tools !== undefined && req.tools.length > 0) {
    throw new RemoteRequestRefusedError("tools")
  }
  if (req.includeTokenProbabilities === true) {
    throw new RemoteRequestRefusedError("token-probabilities")
  }
  const messages: GateInferenceRemoteRequest["messages"] = []
  const boundary = newBoundary()
  for (const message of req.messages) {
    if (typeof message.content !== "string" && !carriesProtonMail(req)) {
      throw new RemoteRequestRefusedError("fenced-material")
    }
    if (message.role === "tool") {
      throw new RemoteRequestRefusedError("tool-message")
    }
    messages.push({
      role: message.role,
      content: renderContent(message.content, boundary, (span) => span),
    })
  }
  return {
    kind: req.kind,
    system: req.system,
    messages,
    ...(req.origin === undefined || !carriesProtonMail(req)
      ? {}
      : {
          origin: { source: req.origin.source, names: [...req.origin.names] },
        }),
    ...(req.jsonSchema === undefined ? {} : { jsonSchema: req.jsonSchema }),
    ...(req.maxTokens === undefined ? {} : { maxTokens: req.maxTokens }),
    vendor,
    ...(step === 0 ? {} : { step }),
  }
}

/** The remote provider: answers from one vendor step of the bucket's chain. */
export interface RemoteProvider {
  /** A client whose every call names `step` and its vendor to the gate (see `toRemoteRequest`). */
  atStep(step: number, vendor: InferenceVendor): ModelClient
}

/**
 * A `RemoteProvider` that answers through the gate. The reply is model output: the caller parses it
 * with its own schema, as it does a local reply. The gate's reply carries no finish reason, so
 * a reply that used the whole `maxTokens` is reported as `length` and the caller's existing
 * handling of a cut-off reply applies.
 */
export function createRemoteClient(
  gate: Pick<InferenceGate, "remote">
): RemoteProvider {
  return {
    atStep: (step, vendor) => ({
      async complete(req, opts) {
        const request = toRemoteRequest(req, vendor, step)
        const reply = await gate.remote(request, opts)
        return resultOf(request, reply)
      },
    }),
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
  const estimatedPromptTokens = estimateTokens(promptText)
  return {
    text: reply.text,
    estimatedPromptTokens,
    // A vendor that reports no counts leaves the estimate as the only number there is.
    reportedPromptTokens: reply.inputTokens ?? estimatedPromptTokens,
    truncationSuspected: false,
    finishReason:
      request.maxTokens !== undefined &&
      reply.outputTokens !== undefined &&
      reply.outputTokens >= request.maxTokens
        ? "length"
        : "stop",
  }
}
