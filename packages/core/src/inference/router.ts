import type { GateInferenceRoutes, InferenceBucket } from "@eido/schemas"
import { AppleDeclinedError } from "./apple"
import { estimateTokens } from "./budget"
import { promptText } from "./request"
import {
  RemoteRequestRefusedError,
  carriesProtonMail,
  toRemoteRequest,
} from "./remote"
import type { RemoteProvider } from "./remote"
import type {
  CompleteOptions,
  InferenceRequest,
  InferenceResult,
  ModelClient,
} from "./types"

// The routed client (ADR 0012, decision 8 and the escalation amendment). It returns a
// `ModelClient`, so the queue and every caller keep `client.complete(request)`; the only caller
// change is naming the request's `kind`. A bucket's `provider` is the first step and its
// `escalateTo` the steps after it; local is the final, implicit step, so a remote provider is
// never required. A step that errors, times out, refuses, or answers with an empty reply, with
// text that is not JSON, or with JSON that fails the request's schema hands the same request to
// the next step. A request the Apple step declines runs on local at once, outside that step's time
// limit and past any later step. A caller abort is rethrown and never escalates.

type Step = InferenceBucket["provider"]

/** A remote call is abandoned, and the request runs locally, after this long. */
export const DEFAULT_REMOTE_TIMEOUT_MS = 30_000

export type RouteLog = (
  event: string,
  fields?: Readonly<Record<string, string>>
) => void

export interface RoutedClientDeps {
  /** The llama.cpp provider. Answers every request no bucket assigns elsewhere, and every fallback. */
  local: ModelClient
  /**
   * The remote provider (`createRemoteClient`): it reaches a vendor only through the gate, and
   * names the step of the bucket's chain a call is for.
   */
  remote: RemoteProvider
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

/** A step answered, but not with a usable reply. `code` is the fixed reason word the log gets. */
export class ReplyRejectedError extends Error {
  readonly code:
    "empty_reply" | "invalid_json" | "schema_mismatch" | "truncated"

  constructor(code: ReplyRejectedError["code"]) {
    super(`the provider's reply was rejected: ${code}`)
    this.name = "ReplyRejectedError"
    this.code = code
  }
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
 * conservative one; the gate checks the limit again with its own. A bucket with `sources` takes
 * only a Proton mail summary, and is the only bucket with a vendor that such a request reaches:
 * a request whose material came from anywhere else never matches it.
 */
export function matchBucket(
  buckets: readonly InferenceBucket[],
  req: InferenceRequest
): InferenceBucket | undefined {
  let inputTokens: number | undefined
  return buckets.find((bucket) => {
    if (!bucket.kinds.includes(req.kind)) return false
    if (bucket.sources !== undefined && !carriesProtonMail(req)) return false
    if (bucket.maxInputTokens === undefined) return true
    inputTokens ??= estimateTokens(promptText(req, "0"))
    return inputTokens <= bucket.maxInputTokens
  })
}

/**
 * The steps tried before the implicit local one: the bucket's `provider`, then `escalateTo`. A
 * chain that already ends on `"local"` drops it, since local is called last either way.
 */
function chainOf(bucket: InferenceBucket): readonly Step[] {
  const steps = [bucket.provider, ...(bucket.escalateTo ?? [])]
  return steps.at(-1) === "local" ? steps.slice(0, -1) : steps
}

function labelOf(step: Step): string {
  if (typeof step === "string") return step
  return "remote"
}

const mayAsk = (vendor: string, opts: CompleteOptions | undefined): boolean =>
  opts?.outside === undefined || opts.outside.includes(vendor)

/**
 * Throws `ReplyRejectedError` when the reply is empty or, for a request in JSON-schema mode, is
 * not JSON or does not match the schema. A request with no schema takes free text, so only
 * emptiness is checked.
 */
export function checkReply(
  reply: InferenceResult,
  req: InferenceRequest
): void {
  if (reply.text.trim() === "") throw new ReplyRejectedError("empty_reply")
  if (req.jsonSchema === undefined) return
  let value: unknown
  try {
    value = JSON.parse(reply.text)
  } catch {
    throw new ReplyRejectedError("invalid_json")
  }
  if (!matchesSchema(req.jsonSchema, value))
    throw new ReplyRejectedError("schema_mismatch")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasType(type: unknown, value: unknown): boolean {
  switch (type) {
    case "object":
      return isRecord(value)
    case "array":
      return Array.isArray(value)
    case "string":
      return typeof value === "string"
    case "number":
      return typeof value === "number" && Number.isFinite(value)
    case "integer":
      return typeof value === "number" && Number.isInteger(value)
    case "boolean":
      return typeof value === "boolean"
    case "null":
      return value === null
    default:
      return true
  }
}

function patternMatches(pattern: unknown, value: string): boolean {
  if (typeof pattern !== "string") return true
  try {
    return new RegExp(pattern, "u").test(value)
  } catch {
    // The caller's own pattern is not the model's fault.
    return true
  }
}

/**
 * Whether `value` satisfies `schema` for the keywords request schemas use: `type`, `enum`,
 * `const`, `properties`, `required`, `additionalProperties: false`, `items`, `minItems`,
 * `maxItems`, `minLength`, `maxLength`, `pattern`, `minimum` and `maximum`. Any other keyword is
 * not enforced here; the caller still parses the reply with its own schema. Core has no JSON
 * Schema dependency, and `@eido/schemas` does not export its validator.
 */
function matchesSchema(schema: unknown, value: unknown): boolean {
  if (!isRecord(schema)) return true
  if (!hasType(schema["type"], value)) return false
  const allowed = schema["enum"]
  if (
    Array.isArray(allowed) &&
    !allowed.some((entry) => JSON.stringify(entry) === JSON.stringify(value))
  )
    return false
  if (
    "const" in schema &&
    JSON.stringify(schema["const"]) !== JSON.stringify(value)
  )
    return false
  if (typeof value === "string") {
    const length = [...value].length
    const min = schema["minLength"]
    const max = schema["maxLength"]
    if (typeof min === "number" && length < min) return false
    if (typeof max === "number" && length > max) return false
    if (!patternMatches(schema["pattern"], value)) return false
  }
  if (typeof value === "number") {
    const min = schema["minimum"]
    const max = schema["maximum"]
    if (typeof min === "number" && value < min) return false
    if (typeof max === "number" && value > max) return false
  }
  if (Array.isArray(value)) {
    const min = schema["minItems"]
    const max = schema["maxItems"]
    if (typeof min === "number" && value.length < min) return false
    if (typeof max === "number" && value.length > max) return false
    if (!value.every((item) => matchesSchema(schema["items"], item)))
      return false
  }
  if (isRecord(value)) {
    const properties = isRecord(schema["properties"])
      ? schema["properties"]
      : {}
    const required = schema["required"]
    if (
      Array.isArray(required) &&
      required.some((key) => typeof key === "string" && !(key in value))
    )
      return false
    if (
      schema["additionalProperties"] === false &&
      Object.keys(value).some((key) => !(key in properties))
    )
      return false
    for (const [key, sub] of Object.entries(properties)) {
      if (key in value && !matchesSchema(sub, value[key])) return false
    }
  }
  return true
}

/**
 * One request's `onText` across the steps that try it. Each step writes the reply from its start,
 * so a later step is heard only where it goes on from what an earlier one already showed.
 */
function sharedText(
  onText: ((delta: string) => void) | undefined
): () => ((delta: string) => void) | undefined {
  let shown = ""
  return () => {
    if (onText === undefined) return undefined
    let text = ""
    return (delta) => {
      text += delta
      if (text.length <= shown.length || !text.startsWith(shown)) return
      const added = text.slice(shown.length)
      shown = text
      onText(added)
    }
  }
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
    let over = false
    const onText = opts?.onText
    const attemptOpts: CompleteOptions = {
      signal,
      ...(onText === undefined
        ? {}
        : {
            onText: (delta) => {
              // A provider that writes on after its attempt ended is not heard.
              if (!over) onText(delta)
            },
          }),
    }
    try {
      return await Promise.race([provider.complete(req, attemptOpts), expired])
    } catch (error) {
      // A provider that honours the signal rejects with its own abort error; name the cause.
      if (timeout.signal.aborted && opts?.signal?.aborted !== true)
        throw new RemoteTimeoutError()
      throw error
    } finally {
      over = true
      clearTimeout(timer)
    }
  }

  async function step(
    provider: Step,
    index: number,
    req: InferenceRequest,
    opts: CompleteOptions | undefined,
    forProtonMail: boolean
  ): Promise<InferenceResult | undefined> {
    if (provider === "local") return local.complete(req, opts)
    if (provider === "apple-on-device")
      return apple === undefined ? undefined : attempt(apple, req, opts)
    // Refuses fenced material, tools and token probabilities before anything is serialised.
    toRemoteRequest(req, provider.vendor)
    // Mail reaches a vendor only from the bucket the owner signed for it.
    if (carriesProtonMail(req) && !forProtonMail)
      throw new RemoteRequestRefusedError("fenced-material")
    // `index` is the position in `[provider, ...escalateTo]`, which `chainOf` keeps even when it
    // drops a trailing local. The gate matches the bucket again, and refuses any other vendor.
    return attempt(remote.atStep(index, provider.vendor), req, opts)
  }

  return {
    async complete(req, opts) {
      const bucket = matchBucket(await buckets(), req)
      if (bucket === undefined) return local.complete(req, opts)
      const steps = chainOf(bucket)
      const nextText = sharedText(opts?.onText)
      const stepOpts = (): CompleteOptions | undefined => {
        const onText = nextText()
        return onText === undefined ? opts : { ...opts, onText }
      }
      for (const [index, provider] of steps.entries()) {
        if (index > 0) opts?.signal?.throwIfAborted()
        if (typeof provider === "object" && !mayAsk(provider.vendor, opts))
          continue
        try {
          const reply = await step(
            provider,
            index,
            req,
            stepOpts(),
            bucket.sources !== undefined
          )
          // An empty Apple slot is local, not a failure.
          if (reply === undefined) continue
          opts?.signal?.throwIfAborted()
          checkReply(reply, req)
          return reply
        } catch (error) {
          if (error instanceof AppleDeclinedError)
            return local.complete(req, stepOpts())
          // The caller gave up: running the request again would answer nobody.
          if (opts?.signal?.aborted === true) throw error
          const next = steps[index + 1]
          const fields = {
            kind: req.kind,
            bucket: bucket.name,
            provider: labelOf(provider),
            reason: reasonOf(error),
          }
          if (next === undefined) {
            log?.("inference.fallback_local", fields)
          } else {
            log?.("inference.escalate", { ...fields, next: labelOf(next) })
          }
        }
      }
      return local.complete(req, stepOpts())
    },
  }
}

/** A short label for why a provider failed: a refusal reason, a gate error code, or the error's name. Never its message. */
export function reasonOf(error: unknown): string {
  if (error instanceof RemoteRequestRefusedError) return error.reason
  if (!(error instanceof Error)) return "unknown"
  return "code" in error && typeof error.code === "string"
    ? error.code
    : error.name
}
