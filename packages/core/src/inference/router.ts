import type { GateInferenceRoutes, InferenceBucket } from "@eido/schemas"
import { estimateTokens } from "./budget"
import { promptText } from "./request"
import { RemoteRequestRefusedError } from "./remote"
import type { CompleteOptions, InferenceRequest, ModelClient } from "./types"

// The routed client (ADR 0012, decision 8). It returns a `ModelClient`, so the queue and every
// caller keep `client.complete(request)`; the only caller change is naming the request's `kind`.
// Local is the default and the fallback: a remote provider is never required.

/** A remote call is abandoned, and the request runs locally, after this long. */
export const DEFAULT_REMOTE_TIMEOUT_MS = 30_000

export type RouteLog = (
  event: string,
  fields?: Readonly<Record<string, string>>
) => void

export interface RoutedClientDeps {
  /** The llama.cpp provider. Answers every request no bucket assigns elsewhere, and every fallback. */
  local: ModelClient
  /** The remote provider (`createRemoteClient`): it reaches a vendor only through the gate. */
  remote: ModelClient
  /**
   * The Apple on-device provider (#1064). Until it is built the slot stays empty and a bucket
   * naming `apple-on-device` runs on `local`.
   */
  apple?: ModelClient
  /**
   * The owner-approved bucket list, read from the gate for each request: core keeps no copy that
   * outlives one. A rejection means local.
   */
  routes: () => Promise<GateInferenceRoutes>
  /** Default `DEFAULT_REMOTE_TIMEOUT_MS`. */
  remoteTimeoutMs?: number
  /** Receives an event for each fallback, with the task kind, bucket and a reason: never prompt text. */
  log?: RouteLog
}

class RemoteTimeoutError extends Error {
  constructor() {
    super("the remote provider did not answer in time")
    this.name = "RemoteTimeoutError"
  }
}

/**
 * The first bucket whose `kinds` include the request's kind and whose `maxInputTokens`, when set,
 * holds the request's estimated prompt. `undefined` means local. The estimate is the router's own
 * conservative one; the gate checks the limit again with its own.
 */
export function matchBucket(
  buckets: readonly InferenceBucket[],
  req: InferenceRequest
): InferenceBucket | undefined {
  let inputTokens: number | undefined
  return buckets.find((bucket) => {
    if (!bucket.kinds.includes(req.kind)) return false
    if (bucket.maxInputTokens === undefined) return true
    inputTokens ??= estimateTokens(promptText(req, "0"))
    return inputTokens <= bucket.maxInputTokens
  })
}

export function createRoutedClient(deps: RoutedClientDeps): ModelClient {
  const { local, remote, apple, routes, log } = deps
  const timeoutMs = deps.remoteTimeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS

  async function buckets(): Promise<readonly InferenceBucket[]> {
    try {
      return (await routes()).buckets
    } catch (error) {
      log?.("inference.routes_unreadable", { reason: reasonOf(error) })
      return []
    }
  }

  async function attempt(
    provider: ModelClient,
    req: InferenceRequest,
    opts: CompleteOptions | undefined
  ) {
    const timeout = new AbortController()
    const timer = setTimeout(() => {
      timeout.abort()
    }, timeoutMs)
    const signal =
      opts?.signal === undefined
        ? timeout.signal
        : AbortSignal.any([opts.signal, timeout.signal])
    // A provider that ignores its signal cannot hold the request past the limit.
    const expired = new Promise<never>((_, reject) => {
      timeout.signal.addEventListener(
        "abort",
        () => {
          reject(new RemoteTimeoutError())
        },
        { once: true }
      )
    })
    try {
      return await Promise.race([provider.complete(req, { signal }), expired])
    } catch (error) {
      // A provider that honours the signal rejects with its own abort error; name the cause.
      if (timeout.signal.aborted && opts?.signal?.aborted !== true)
        throw new RemoteTimeoutError()
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    async complete(req, opts) {
      const bucket = matchBucket(await buckets(), req)
      const provider = bucket?.provider
      if (
        bucket === undefined ||
        provider === undefined ||
        provider === "local"
      )
        return local.complete(req, opts)
      // An empty Apple slot is local, not a failure.
      const target = provider === "apple-on-device" ? apple : remote
      if (target === undefined) return local.complete(req, opts)
      try {
        return await attempt(target, req, opts)
      } catch (error) {
        // The caller gave up: running the request again would answer nobody.
        if (opts?.signal?.aborted === true) throw error
        log?.("inference.fallback_local", {
          kind: req.kind,
          bucket: bucket.name,
          provider: provider === "apple-on-device" ? provider : "remote",
          reason: reasonOf(error),
        })
        return local.complete(req, opts)
      }
    },
  }
}

/** A short label for why a provider failed: a refusal reason, a gate error code, or the error's name. Never its message. */
function reasonOf(error: unknown): string {
  if (error instanceof RemoteRequestRefusedError) return error.reason
  if (!(error instanceof Error)) return "unknown"
  return "code" in error && typeof error.code === "string"
    ? error.code
    : error.name
}
