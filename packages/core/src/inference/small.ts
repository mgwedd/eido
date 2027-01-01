import type { InferenceTaskKind } from "@eido/schemas"
import { connectModelClient, readContextTokens } from "./client"
import { InferenceError } from "./errors"
import { ReplyRejectedError, checkReply, reasonOf } from "./reply"
import type { ReplyLog } from "./reply"
import type { CompleteOptions, ModelClient, ModelServerConfig } from "./types"

/**
 * The jobs the second, smaller model takes when the owner has set one up: short sorting and
 * summing up, where a quick answer is worth more than a careful one and a bad one is caught by the
 * reply's schema. The check on what a proposed write holds (`propose.sensitivity`) is not here: it
 * is a guard.
 */
export const SMALL_MODEL_KINDS: ReadonlySet<InferenceTaskKind> = new Set([
  "ask.route",
  "digest.summarize",
  "extraction.document_type",
])

/**
 * How long the small server may take to say that it is there. Loading the model is not in this: a
 * server that unloaded it while idle loads it for the first request, which waits for that.
 */
export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000

export type SmallModelConfig = Omit<ModelServerConfig, "contextTokens"> & {
  /** Default `DEFAULT_CONNECT_TIMEOUT_MS`. */
  connectTimeoutMs?: number
}

/**
 * The second, smaller llama-server (ADR 0012, small model amendment): the same client as the main
 * model's, connected by the first request that needs it. Nothing here waits for the server or
 * fails at start. A failed connect rejects that request alone, and after any failure the next
 * request connects again, so a server that comes back is found, with the context size it then
 * reports, without a restart of core.
 */
export function createSmallModelClient(config: SmallModelConfig): ModelClient {
  const { connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, ...server } = config
  let connected: ModelClient | undefined

  async function connect(signal: AbortSignal | undefined) {
    const timeout = AbortSignal.timeout(connectTimeoutMs)
    const contextTokens = await readContextTokens(server.baseUrl, {
      signal:
        signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    })
    return connectModelClient({ ...server, contextTokens }, { signal })
  }

  return {
    async complete(req, opts) {
      try {
        connected ??= await connect(opts?.signal)
        return await connected.complete(req, opts)
      } catch (error) {
        connected = undefined
        throw error
      }
    },
  }
}

export interface PairedModelsDeps {
  main: ModelClient
  small: ModelClient
  /** How long the small model may take before the main one is asked. */
  timeoutMs: number
  /** Hears that the main model answered in the small one's place, and why: never prompt text. */
  log?: ReplyLog
}

/**
 * Both local models as one: the small one answers its kinds of job, and the main one all others and
 * whatever the small one does not answer well. Both are on this Mac, so which of them reads a text
 * is no question of access, and a small model that is down sends nothing anywhere.
 */
export function pairModels(deps: PairedModelsDeps): ModelClient {
  const { main, small, timeoutMs, log } = deps
  return {
    async complete(req, opts) {
      if (!SMALL_MODEL_KINDS.has(req.kind)) return main.complete(req, opts)
      const timeout = AbortSignal.timeout(timeoutMs)
      // The small model's text is not heard as it comes: the main one may still have to start over.
      const smallOpts: CompleteOptions = {
        signal:
          opts?.signal === undefined
            ? timeout
            : AbortSignal.any([opts.signal, timeout]),
      }
      try {
        const reply = await small.complete(req, smallOpts)
        // The main model has the larger context: it gets a prompt the small one seems to have cut.
        if (reply.truncationSuspected) throw new ReplyRejectedError("truncated")
        checkReply(reply, req)
        return reply
      } catch (error) {
        if (opts?.signal?.aborted === true) throw error
        log?.("inference.small_model_skipped", {
          kind: req.kind,
          reason: timeout.aborted
            ? "timeout"
            : error instanceof InferenceError
              ? error.kind
              : reasonOf(error),
        })
        return main.complete(req, opts)
      }
    },
  }
}
