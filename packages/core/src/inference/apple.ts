import { connect } from "node:net"
import { estimateTokens, requiredTokens } from "./budget"
import { InferenceError } from "./errors"
import { plainContent } from "./fence"
import type {
  ChatMessage,
  CompleteOptions,
  InferenceRequest,
  InferenceResult,
  ModelClient,
} from "./types"

// Apple's on-device language model (#1064, ADR 0012), reached through Eido Helper's inference
// socket (`apps/helper/README.md`, "On-device model"). It is a reader of the access rules like any
// other AI outside eido, so it gets only a prompt the gate cleared. The prompt goes to a Unix
// socket on this Mac, and the helper uses the on-device model only, never Private Cloud Compute.
//
// It is a `ModelClient` that serves the cases the on-device model suits and declines every other
// one with `AppleDeclinedError`, on which its caller goes on without it:
// - a request with a fenced block (#281), a tool, token probabilities or a seed, which the helper's
//   plain-prompt protocol cannot carry or honour;
// - a request marked `onMac`: it holds what the owner told eido about themselves (ADR 0027), which
//   only a model that eido runs itself may read;
// - a request that does not fit the model's 8,192-token context (macOS 27.2; macOS 26 has 4,096 and
//   answers a prompt past that with `context_exceeded`, which is declined too);
// - a model that is unavailable here, or a helper that is down, slow, or answers anything but a reply.
// The first four are decided before the helper sees any prompt text. The model's availability is
// asked with a request that carries none. A caller's abort is passed on as it is.
//
// Nothing here logs or throws a prompt or a reply: `onFallback` gets one fixed word.

/**
 * The model's context window in tokens (Apple's `SystemLanguageModel.contextSize`): 8,192 on macOS
 * 27.2, the Mac Eido runs on (checked by hand, #1070). macOS 26 has 4,096; there a prompt between
 * the two passes core's estimate, the helper answers `context_exceeded`, so the larger budget
 * costs one wasted helper call and never a wrong answer.
 */
export const APPLE_CONTEXT_TOKENS = 8192

/** Tokens reserved for the reply when a request sets no `maxTokens`. */
export const APPLE_DEFAULT_REPLY_TOKENS = 1024

/** Why Apple's model did not take a request. A fixed word, never request text. */
export type AppleFallbackReason =
  /** A tool, token probabilities or a seed: the on-device model cannot serve them. */
  | "unsupported_request"
  /** It holds the owner's memories (`onMac`), which no model outside eido reads. */
  | "holds_memories"
  /** A fenced block, which only llama-server can render as tokens. */
  | "fenced_input"
  | "over_context"
  /** The model is off, not ready or not supported on this Mac. */
  | "unavailable"
  /** The helper could not be reached or answered badly. */
  | "helper_failed"
  /** The helper answered with an error code, such as `context_exceeded` or `timeout`. */
  | "model_failed"

export interface AppleOnDeviceConfig {
  /** The helper's inference socket: an absolute path. */
  socketPath: string
  /** Default `APPLE_CONTEXT_TOKENS`. */
  contextTokens?: number
  /** Default `APPLE_DEFAULT_REPLY_TOKENS`. */
  maxReplyTokens?: number
  /** Safety margin on the reservation, as in `requiredTokens`. Default 0.10. */
  marginRatio?: number
  /** Characters per estimated token. Default 3. */
  charsPerToken?: number
  /** How long to wait for the helper to answer one `respond`. Default 75000 ms. */
  respondTimeoutMs?: number
  /** How long to wait for the helper to answer the availability probe. Default 5000 ms. */
  probeTimeoutMs?: number
  /** Called once per fallback. It gets a reason word and nothing from the request. */
  onFallback?: (reason: AppleFallbackReason) => void
}

// The helper waits 60 s for the model; the client waits a little longer so the helper's own
// `timeout` code reaches it.
const DEFAULT_RESPOND_TIMEOUT_MS = 75_000
const DEFAULT_PROBE_TIMEOUT_MS = 5_000
// The helper refuses a reply over 262,144 bytes of text; JSON escaping can make each byte six.
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

/**
 * The on-device model did not take the request.
 */
export class AppleDeclinedError extends Error {
  readonly code: AppleFallbackReason
  /** Whether the helper was handed the prompt before it failed. */
  readonly handed: boolean
  constructor(reason: AppleFallbackReason, handed: boolean) {
    super(`the on-device model did not take the request: ${reason}`)
    this.name = "AppleDeclinedError"
    this.code = reason
    this.handed = handed
  }
}

class HelperFailure extends Error {
  constructor(message: string) {
    super(message)
    this.name = "HelperFailure"
  }
}

class HelperCode extends Error {
  readonly code: string
  constructor(code: string) {
    super(`the on-device model socket answered with ${code}`)
    this.name = "HelperCode"
    this.code = code
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function frame(body: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(body), "utf8")
  const header = Buffer.alloc(4)
  header.writeUInt32BE(json.length, 0)
  return Buffer.concat([header, json])
}

/** One framed request and one framed reply on a fresh connection, as the helper serves them. */
function exchange(
  socketPath: string,
  request: unknown,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    const chunks: Buffer[] = []
    let received = 0
    let settled = false

    const settle = (done: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      socket.destroy()
      done()
    }
    const fail = (message: string) =>
      settle(() => reject(new HelperFailure(message)))
    const onAbort = () =>
      settle(() =>
        reject(new InferenceError("aborted", null, "the request was aborted"))
      )
    const timer = setTimeout(
      () => fail("the on-device model socket did not answer in time"),
      timeoutMs
    )
    if (signal?.aborted === true) {
      onAbort()
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })

    socket.once("connect", () => {
      socket.write(frame(request))
    })
    let reason = "closed without a reply"
    socket.on("error", (error: NodeJS.ErrnoException) => {
      reason = error.code ?? error.name
    })
    socket.once("close", () =>
      fail(`the on-device model socket gave no reply (${reason})`)
    )
    let expected: number | null = null
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk)
      received += chunk.length
      if (expected === null && received >= 4) {
        expected = Buffer.concat(chunks).readUInt32BE(0)
        if (expected > MAX_RESPONSE_BYTES) {
          fail("the on-device model socket's reply is too large")
          return
        }
      }
      if (expected === null || received < 4 + expected) return
      if (received > 4 + expected) {
        fail("the on-device model socket sent more than one frame")
        return
      }
      let value: unknown
      try {
        value = JSON.parse(Buffer.concat(chunks).subarray(4).toString("utf8"))
      } catch {
        fail("the on-device model socket's reply is not JSON")
        return
      }
      settle(() => resolve(value))
    })
  })
}

/** The `result` of an `ok` reply, or throws: a code the helper sent, or a reply of another shape. */
function readResult(answer: unknown): Record<string, unknown> {
  if (!isRecord(answer)) throw new HelperFailure("the reply is not an object")
  if (answer["ok"] === false) {
    const code = answer["code"]
    throw new HelperCode(typeof code === "string" ? code : "unknown")
  }
  const result = answer["result"]
  if (answer["ok"] !== true || !isRecord(result)) {
    throw new HelperFailure("the reply has an unknown shape")
  }
  return result
}

function hasFencedBlock(messages: readonly ChatMessage[]): boolean {
  return messages.some(
    (message) =>
      typeof message.content !== "string" &&
      message.content.some((part) => typeof part !== "string")
  )
}

/** The instructions: the system prompt, then the schema the reply has to match. */
function instructionsFor(req: InferenceRequest): string {
  if (req.jsonSchema === undefined) return req.system
  return `${req.system}\n\nReply with only JSON that matches this JSON Schema:\n${JSON.stringify(req.jsonSchema)}`
}

/** The conversation as one prompt: the lone message as written, several with their roles named. */
function promptFor(messages: readonly ChatMessage[]): string {
  const [only] = messages
  if (messages.length === 1 && only !== undefined) {
    return plainContent(only.content)
  }
  return messages
    .map((message) => `${message.role}: ${plainContent(message.content)}`)
    .join("\n\n")
}

/**
 * A `ModelClient` for the on-device model. It answers from Apple's model when it can and
 * rejects with `AppleDeclinedError` when it cannot; the caller's schema parses the reply.
 */
export function createAppleOnDeviceClient(
  config: AppleOnDeviceConfig
): ModelClient {
  const contextTokens = config.contextTokens ?? APPLE_CONTEXT_TOKENS
  const defaultReply = config.maxReplyTokens ?? APPLE_DEFAULT_REPLY_TOKENS
  const respondTimeoutMs = config.respondTimeoutMs ?? DEFAULT_RESPOND_TIMEOUT_MS
  const probeTimeoutMs = config.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS

  const decline = (
    reason: AppleFallbackReason,
    handed = false
  ): AppleDeclinedError => {
    config.onFallback?.(reason)
    return new AppleDeclinedError(reason, handed)
  }

  /** The on-device answer, or the reason the model could not give one. Throws on a bad helper. */
  const askDevice = async (
    input: {
      instructions: string
      prompt: string
      estimatedPromptTokens: number
    },
    req: InferenceRequest,
    opts: CompleteOptions | undefined,
    onHanded: () => void
  ): Promise<InferenceResult | AppleFallbackReason> => {
    const availability = readResult(
      await exchange(
        config.socketPath,
        { op: "availability" },
        probeTimeoutMs,
        opts?.signal
      )
    )
    if (availability["available"] !== true) return "unavailable"
    onHanded()
    const result = readResult(
      await exchange(
        config.socketPath,
        {
          op: "respond",
          kind: req.kind,
          prompt: input.prompt,
          instructions: input.instructions,
          ...(req.maxTokens === undefined ? {} : { maxTokens: req.maxTokens }),
          // A negative temperature is core's request for greedy decoding (the sensitivity
          // classifier and the extraction steps send -1). The helper accepts 0 to 2 and refuses
          // anything else, which would send every such request to llama.cpp. Zero is greedy.
          ...(req.temperature === undefined
            ? {}
            : { temperature: Math.max(0, req.temperature) }),
        },
        respondTimeoutMs,
        opts?.signal
      )
    )
    const text = result["text"]
    if (typeof text !== "string" || text === "") {
      throw new HelperFailure("the reply holds no text")
    }
    // The on-device model reports no token counts and no stop reason, so the prompt count is the
    // estimate and the reply is taken as finished: a reply cut at `maxTokens` reaches the caller's
    // schema parser, which refuses it.
    return {
      text,
      estimatedPromptTokens: input.estimatedPromptTokens,
      reportedPromptTokens: input.estimatedPromptTokens,
      truncationSuspected: false,
      finishReason: "stop",
    }
  }

  return {
    async complete(req, opts) {
      if (req.onMac === true) throw decline("holds_memories")
      if (
        (req.tools !== undefined && req.tools.length > 0) ||
        req.includeTokenProbabilities === true ||
        req.seed !== undefined
      ) {
        throw decline("unsupported_request")
      }
      if (hasFencedBlock(req.messages)) {
        throw decline("fenced_input")
      }

      const instructions = instructionsFor(req)
      const prompt = promptFor(req.messages)
      const estimatedPromptTokens =
        estimateTokens(instructions, config.charsPerToken) +
        estimateTokens(prompt, config.charsPerToken)
      const replyTokens = req.maxTokens ?? defaultReply
      if (
        requiredTokens(estimatedPromptTokens, replyTokens, config.marginRatio) >
        contextTokens
      ) {
        throw decline("over_context")
      }

      let handed = false
      let answered: InferenceResult | AppleFallbackReason
      try {
        answered = await askDevice(
          { instructions, prompt, estimatedPromptTokens },
          req,
          opts,
          () => (handed = true)
        )
      } catch (error) {
        if (error instanceof InferenceError) throw error
        if (opts?.signal?.aborted === true) {
          throw new InferenceError("aborted", null, "the request was aborted")
        }
        answered =
          error instanceof HelperCode ? "model_failed" : "helper_failed"
      }
      if (typeof answered === "string") throw decline(answered, handed)
      return answered
    },
  }
}
