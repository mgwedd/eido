import {
  DEFAULT_CHARS_PER_TOKEN,
  DEFAULT_MARGIN_RATIO,
  assertFits,
  estimateTokens,
  truncationSuspected,
} from "./budget"
import {
  InferenceError,
  MaterialMarkerError,
  UnsupportedModelServerError,
} from "./errors"
import type { RequiredServerFeature } from "./errors"
import { newBoundary } from "./fence"
import {
  buildCompletionBody,
  buildTemplateBody,
  canonicalize,
  promptText,
} from "./request"
import {
  applyEvent,
  finishStream,
  initialStreamState,
  splitEvents,
} from "./stream"
import type {
  CompleteOptions,
  InferenceRequest,
  InferenceResult,
  ModelClient,
  ModelClientDeps,
  ModelServerConfig,
} from "./types"

/** A completion that takes longer than this is aborted. Overridable with `requestTimeoutMs`. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000

export const DEFAULT_TRIPWIRE_RATIO = 0.6
export const DEFAULT_TRIPWIRE_MIN_PROMPT_TOKENS = 500

// `URL.hostname` keeps the brackets around an IPv6 address.
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "[::1]", "localhost"])

/** `baseUrl` without a trailing slash; throws unless it is http(s) on a loopback host. */
export function loopbackBaseUrl(baseUrl: string): string {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch (cause) {
    throw new Error(
      `model server baseUrl ${JSON.stringify(baseUrl)} is not a URL`,
      {
        cause,
      }
    )
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(
      `model server baseUrl must be http or https, not ${url.protocol}`
    )
  }
  if (!LOOPBACK_HOSTNAMES.has(url.hostname)) {
    throw new Error(
      `inference is local: model server baseUrl must be 127.0.0.1, ::1 or localhost, not ${url.hostname}`
    )
  }
  // A loop, not /\/+$/: that regex backtracks quadratically on a long run of slashes.
  let end = baseUrl.length
  while (baseUrl[end - 1] === "/") end -= 1
  return baseUrl.slice(0, end)
}

function positive(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(
      `${name} must be a positive number, not ${String(value)}`
    )
  }
  return value
}

function ratio(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(
      `${name} must be between 0 and 1, not ${String(value)}`
    )
  }
  return value
}

// Cancelling a body or reader that already failed rejects with that failure; it is reported
// through the error thrown next, so the rejection itself carries nothing new.
function ignore(): void {}

function abortedError(
  cause: unknown,
  signal: AbortSignal | undefined
): InferenceError {
  const timedOut =
    signal?.reason instanceof Error && signal.reason.name === "TimeoutError"
  return new InferenceError(
    "aborted",
    null,
    timedOut ? "inference request timed out" : "inference request aborted",
    { cause }
  )
}

async function post(
  doFetch: typeof fetch,
  url: string,
  body: string,
  signal: AbortSignal | undefined
): Promise<Response> {
  try {
    return await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal,
    })
  } catch (cause) {
    if (signal?.aborted === true) throw abortedError(cause, signal)
    throw new InferenceError("unreachable", null, "model server unreachable", {
      cause,
    })
  }
}

async function readStream(
  response: Response,
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  onText: ((delta: string) => void) | undefined
): Promise<ReturnType<typeof finishStream>> {
  const status = response.status
  const reader = body.getReader()
  // One decoder over every byte of the body: `stream: true` holds back a UTF-8 sequence split
  // across chunks until its remaining bytes arrive. `fatal` rejects invalid UTF-8.
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const state = initialStreamState()
  let buffer = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      buffer += done
        ? decoder.decode()
        : decoder.decode(value, { stream: true })
      const { events, rest } = splitEvents(buffer)
      buffer = rest
      for (const event of events) applyEvent(state, event, status, onText)
      if (done) break
    }
    if (buffer.trim() !== "") applyEvent(state, buffer, status, onText)
    return finishStream(state, status)
  } catch (cause) {
    await reader.cancel().catch(ignore)
    if (cause instanceof InferenceError) throw cause
    if (signal?.aborted === true) throw abortedError(cause, signal)
    throw new InferenceError("malformed", status, "could not read the stream", {
      cause,
    })
  }
}

function completionProbabilities(
  value: unknown,
  text: string
): readonly { bytes: readonly number[]; probability: number }[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const result: { bytes: number[]; probability: number }[] = []
  const allBytes: number[] = []
  try {
    for (const entry of value) {
      if (!isRecord(entry)) return undefined
      const token = entry
      if (!Array.isArray(token.bytes)) return undefined
      const bytes: number[] = []
      for (const byte of token.bytes) {
        if (
          typeof byte !== "number" ||
          !Number.isInteger(byte) ||
          byte < 0 ||
          byte > 255
        )
          return undefined
        bytes.push(byte)
      }
      if (bytes.length === 0) return undefined
      const probability =
        typeof token.logprob === "number" &&
        Number.isFinite(token.logprob) &&
        token.logprob <= 0
          ? Math.exp(token.logprob)
          : token.prob
      if (
        typeof probability !== "number" ||
        !Number.isFinite(probability) ||
        probability < 0 ||
        probability > 1
      )
        return undefined
      allBytes.push(...bytes)
      result.push({ bytes, probability })
    }
  } catch {
    return undefined
  }
  try {
    return decoder.decode(new Uint8Array(allBytes)) === text
      ? result
      : undefined
  } catch {
    return undefined
  }
}

async function readCompletion(
  response: Response,
  signal: AbortSignal | undefined,
  onText: ((delta: string) => void) | undefined
): Promise<{
  text: string
  finishReason: "stop" | "length"
  promptTokens: number
  tokenProbabilities?: readonly {
    bytes: readonly number[]
    probability: number
  }[]
}> {
  if (response.body === null)
    throw new InferenceError(
      "malformed",
      response.status,
      "response has no body"
    )
  const type = response.headers.get("content-type") ?? ""
  if (!type.includes("application/json"))
    return readStream(response, response.body, signal, onText)
  let answer: unknown
  try {
    answer = await response.json()
  } catch (cause) {
    if (signal?.aborted === true) throw abortedError(cause, signal)
    throw new InferenceError(
      "malformed",
      response.status,
      "completion answer is not JSON",
      { cause }
    )
  }
  if (
    !isRecord(answer) ||
    typeof answer.content !== "string" ||
    typeof answer.tokens_evaluated !== "number" ||
    !Number.isSafeInteger(answer.tokens_evaluated) ||
    answer.tokens_evaluated < 0
  ) {
    throw new InferenceError(
      "malformed",
      response.status,
      "completion answer is malformed"
    )
  }
  const finish =
    answer.stop_type === "eos" || answer.stop_type === "word"
      ? "stop"
      : answer.stop_type === "limit"
        ? "length"
        : undefined
  if (finish === undefined)
    throw new InferenceError(
      "malformed",
      response.status,
      "completion stop_type is not handled"
    )
  const probabilities = completionProbabilities(
    answer.completion_probabilities,
    answer.content
  )
  return {
    text: answer.content,
    finishReason: finish,
    promptTokens: answer.tokens_evaluated,
    ...(probabilities === undefined
      ? {}
      : { tokenProbabilities: probabilities }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

// A route llama-server does not have answers 404 (or 405/501 behind some proxies).
const MISSING_ROUTE = new Set([404, 405, 501])

const ENDPOINT: Record<
  Exclude<RequiredServerFeature, "parse_special">,
  string
> = {
  "apply-template": "/apply-template",
  tokenize: "/tokenize",
}

async function postJson(
  doFetch: typeof fetch,
  baseUrl: string,
  feature: "apply-template" | "tokenize",
  body: string,
  signal: AbortSignal | undefined
): Promise<Record<string, unknown>> {
  const path = ENDPOINT[feature]
  const response = await post(doFetch, `${baseUrl}${path}`, body, signal)
  if (!response.ok) {
    await response.body?.cancel().catch(ignore)
    if (MISSING_ROUTE.has(response.status)) {
      throw new UnsupportedModelServerError(
        feature,
        `model server has no ${path} (answered ${String(response.status)}): inference needs it to keep material out of the special-token parser`
      )
    }
    throw new InferenceError(
      "http",
      response.status,
      `model server answered ${String(response.status)} on ${path}`
    )
  }
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch (cause) {
    if (signal?.aborted === true) throw abortedError(cause, signal)
    throw new InferenceError(
      "malformed",
      response.status,
      `${path} answer is not JSON`,
      { cause }
    )
  }
  if (!isRecord(parsed)) {
    throw new InferenceError(
      "malformed",
      response.status,
      `${path} answer is not an object`
    )
  }
  return parsed
}

/** The chat template rendered by the server, with placeholders where material goes. */
async function applyTemplate(
  doFetch: typeof fetch,
  baseUrl: string,
  body: string,
  signal: AbortSignal | undefined
): Promise<string> {
  const answer = await postJson(
    doFetch,
    baseUrl,
    "apply-template",
    body,
    signal
  )
  if (typeof answer.prompt !== "string") {
    throw new InferenceError(
      "malformed",
      200,
      "/apply-template answer has no prompt"
    )
  }
  return answer.prompt
}

interface TokenizeArgs {
  /** Prepend the model's BOS token. Only the first trusted piece sets it. */
  addSpecial: boolean
  /** Turn special-token text into control tokens. Never set for material. */
  parseSpecial: boolean
}

function tokenizeBody(
  content: string,
  args: TokenizeArgs,
  withPieces = false
): string {
  return JSON.stringify({
    content,
    add_special: args.addSpecial,
    parse_special: args.parseSpecial,
    ...(withPieces ? { with_pieces: true } : {}),
  })
}

function isTokenId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
}

async function tokenize(
  doFetch: typeof fetch,
  baseUrl: string,
  content: string,
  args: TokenizeArgs,
  signal: AbortSignal | undefined
): Promise<number[]> {
  const answer = await postJson(
    doFetch,
    baseUrl,
    "tokenize",
    tokenizeBody(content, args),
    signal
  )
  const tokens = answer.tokens
  if (!Array.isArray(tokens) || !tokens.every(isTokenId)) {
    throw new InferenceError(
      "malformed",
      200,
      "/tokenize answer has no list of token ids"
    )
  }
  return tokens
}

/** One token with its text; `piece` is null when the server sent it as raw bytes. */
interface Piece {
  id: number
  piece: string | null
}

function isByteList(value: unknown): boolean {
  return Array.isArray(value) && value.every((b) => isTokenId(b) && b <= 255)
}

/** `/tokenize` with `with_pieces`: each id with its text, so trusted pieces show their markers. */
async function tokenizePieces(
  doFetch: typeof fetch,
  baseUrl: string,
  content: string,
  args: TokenizeArgs,
  signal: AbortSignal | undefined
): Promise<Piece[]> {
  const answer = await postJson(
    doFetch,
    baseUrl,
    "tokenize",
    tokenizeBody(content, args, true),
    signal
  )
  const tokens = answer.tokens
  const pieces: Piece[] = []
  if (Array.isArray(tokens)) {
    for (const token of tokens) {
      if (!isRecord(token) || !isTokenId(token.id)) break
      if (typeof token.piece === "string") {
        pieces.push({ id: token.id, piece: token.piece })
      } else if (isByteList(token.piece)) {
        pieces.push({ id: token.id, piece: null })
      } else break
    }
  }
  if (!Array.isArray(tokens) || pieces.length !== tokens.length) {
    throw new InferenceError(
      "malformed",
      200,
      "/tokenize answer has no list of token ids"
    )
  }
  return pieces
}

const MARKER_PUNCTUATION = /[<>[\]|]/u
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u
// One whole `<|…>` or `<…|>` form (so `<|…|>` too), with something between the bars and
// brackets. In the pinned Gemma 4 vocabulary only `<|"|>` (id 52) has this shape and no letter.
const BARRED_ANGLE_FORM = /^(?:<\|[\s\S]+>|<[\s\S]+\|>)$/u

/**
 * Whether a token of the rendered template reads as a chat-template marker: its text mixes
 * letters or digits with `<`, `>`, `[`, `]` or `|`, as `<|turn>`, `<channel|>`, `[INST]` and
 * `<|im_start|>` do, or it is one whole barred angle form such as Gemma 4's `<|"|>` (#542).
 * Plain words, punctuation and whitespace do not, so material may share them: ` <`, `|>`, `||`,
 * `->`, `[]` and letterless `[...]` or `[*]` are ordinary tokens.
 */
export function isMarkerPiece(piece: string): boolean {
  return (
    (MARKER_PUNCTUATION.test(piece) && LETTER_OR_DIGIT.test(piece)) ||
    BARRED_ANGLE_FORM.test(piece)
  )
}

// A private-use character no template writes, around a per-request nonce.
const MARK = "\u{F8FF}"

/** What stands in for span `index` in the template body. */
export function placeholder(nonce: string, index: number): string {
  return `${MARK}eido:${nonce}:${String(index)}${MARK}`
}

/**
 * The rendered prompt cut at its placeholders: trusted pieces around the spans, in order. Each
 * placeholder must appear exactly once and in order, or the template changed something it must
 * not have, and nothing is sent.
 */
export function splitRendered(
  rendered: string,
  nonce: string,
  spanCount: number
): string[] {
  const pieces: string[] = []
  let cursor = 0
  let expected = 0
  const marks = new RegExp(`${MARK}eido:${nonce}:(\\d+)${MARK}`, "gu")
  for (const match of rendered.matchAll(marks)) {
    if (match[1] !== String(expected)) {
      throw new InferenceError(
        "malformed",
        200,
        "the rendered template does not hold each material placeholder once, in order"
      )
    }
    pieces.push(rendered.slice(cursor, match.index))
    cursor = match.index + match[0].length
    expected += 1
  }
  if (expected !== spanCount) {
    throw new InferenceError(
      "malformed",
      200,
      "the rendered template does not hold each material placeholder once, in order"
    )
  }
  pieces.push(rendered.slice(cursor))
  return pieces
}

/** How many `/tokenize` calls of one prompt run at once. */
const TOKENIZE_AT_ONCE = 6

/** Runs `calls`, at most `atOnce` together; their results in the order given. */
async function inOrder<T>(
  calls: readonly (() => Promise<T>)[],
  atOnce: number
): Promise<T[]> {
  const results = new Array<T>(calls.length)
  const waiting = [...calls.entries()]
  const worker = async (): Promise<void> => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const [i, call] = next
      try {
        results[i] = await call()
      } catch (error) {
        // Nothing is sent, so the calls not yet made are pointless.
        waiting.length = 0
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: atOnce }, worker))
  return results
}

/**
 * The prompt as token ids. Trusted pieces (template, system prompt, owner words, block tags) are
 * tokenized with special tokens on; every material span alone with `parse_special: false`, so
 * no text inside material can become a control token. The first piece carries the BOS token,
 * which the server strips from the rendered template.
 *
 * A server still matches user-defined tokens in plain text (Gemma 4's `<|channel>`, #536), so
 * any material span holding an id that a trusted piece uses as a marker is refused with
 * `MaterialMarkerError`, and nothing is sent.
 */
async function promptTokens(
  doFetch: typeof fetch,
  baseUrl: string,
  pieces: readonly string[],
  spans: readonly string[],
  signal: AbortSignal | undefined
): Promise<number[]> {
  const markers = new Set<number>()
  const materialIds = new Set<number>()
  const trusted = async (piece: string, first: boolean): Promise<number[]> => {
    const tokens = await tokenizePieces(
      doFetch,
      baseUrl,
      piece,
      { addSpecial: first, parseSpecial: true },
      signal
    )
    for (const token of tokens)
      if (token.piece !== null && isMarkerPiece(token.piece))
        markers.add(token.id)
    return tokens.map((token) => token.id)
  }
  const material = async (span: string): Promise<number[]> => {
    const spanIds = await tokenize(
      doFetch,
      baseUrl,
      span,
      { addSpecial: false, parseSpecial: false },
      signal
    )
    for (const id of spanIds) materialIds.add(id)
    return spanIds
  }
  const calls = pieces.flatMap((piece, i) => {
    const span = spans[i]
    return [
      ...(i === 0 || piece !== "" ? [() => trusted(piece, i === 0)] : []),
      ...(span === undefined || span === "" ? [] : [() => material(span)]),
    ]
  })
  const ids = (await inOrder(calls, TOKENIZE_AT_ONCE)).flat()
  const found = [...materialIds].filter((id) => markers.has(id))
  if (found.length > 0)
    throw new MaterialMarkerError(found.sort((a, b) => a - b))
  return ids
}

/**
 * A client for one loopback llama-server. It refuses oversized prompts and never retries. Each
 * request renders the chat template with `/apply-template`, tokenizes with `/tokenize` and sends
 * token ids to `/completion`; a server without those routes fails with
 * `UnsupportedModelServerError` before any prompt is sent. Use `connectModelClient` at startup.
 */
export function createModelClient(
  config: ModelServerConfig,
  deps: ModelClientDeps = {}
): ModelClient {
  const baseUrl = loopbackBaseUrl(config.baseUrl)
  const contextTokens = positive("contextTokens", config.contextTokens)
  const maxReplyTokens = positive("maxReplyTokens", config.maxReplyTokens)
  const marginRatio = ratio(
    "marginRatio",
    config.marginRatio ?? DEFAULT_MARGIN_RATIO
  )
  const charsPerToken = positive(
    "charsPerToken",
    config.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN
  )
  const tripwireRatio = ratio(
    "tripwireRatio",
    config.tripwireRatio ?? DEFAULT_TRIPWIRE_RATIO
  )
  const tripwireMin =
    config.tripwireMinPromptTokens ?? DEFAULT_TRIPWIRE_MIN_PROMPT_TOKENS
  const doFetch = deps.fetch ?? fetch
  const chatTemplateKwargs = config.chatTemplateKwargs
  const requestTimeoutMs = positive(
    "requestTimeoutMs",
    config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  )

  return {
    async complete(
      req: InferenceRequest,
      opts: CompleteOptions = {}
    ): Promise<InferenceResult> {
      const maxTokens = req.maxTokens ?? maxReplyTokens
      // A fresh boundary per request: no material can know another request's.
      const boundary = newBoundary()
      const estimatedPromptTokens = estimateTokens(
        promptText(req, boundary),
        charsPerToken
      )
      // Refuse, don't truncate: nothing is sent, and the input is never shortened to fit.
      assertFits(estimatedPromptTokens, maxTokens, contextTokens, marginRatio)

      // One deadline for the whole completion (template, tokenize, generate and the stream),
      // joined with the caller's own signal. A timeout surfaces as an `aborted` InferenceError.
      const timeout = AbortSignal.timeout(requestTimeoutMs)
      const signal =
        opts.signal === undefined
          ? timeout
          : AbortSignal.any([opts.signal, timeout])

      const nonce = newBoundary()
      const spans: string[] = []
      const templateBody = buildTemplateBody(
        req,
        boundary,
        (span) => {
          const mark = placeholder(nonce, spans.length)
          spans.push(span)
          return mark
        },
        chatTemplateKwargs
      )
      const rendered = await applyTemplate(
        doFetch,
        baseUrl,
        templateBody,
        signal
      )
      const pieces = splitRendered(rendered, nonce, spans.length)
      const tokens = await promptTokens(doFetch, baseUrl, pieces, spans, signal)

      const response = await post(
        doFetch,
        `${baseUrl}/completion`,
        buildCompletionBody(req, tokens, maxTokens),
        signal
      )
      if (!response.ok) {
        await response.body?.cancel().catch(ignore)
        throw new InferenceError(
          "http",
          response.status,
          `model server answered ${String(response.status)}`
        )
      }
      const streamed = await readCompletion(response, signal, opts.onText)
      return {
        text: streamed.text,
        ...(streamed.tokenProbabilities === undefined
          ? {}
          : { tokenProbabilities: streamed.tokenProbabilities }),
        estimatedPromptTokens,
        reportedPromptTokens: streamed.promptTokens,
        truncationSuspected: truncationSuspected(
          estimatedPromptTokens,
          streamed.promptTokens,
          tripwireRatio,
          tripwireMin
        ),
        finishReason: streamed.finishReason,
      }
    },
  }
}

const PROBE_TEXT = "probe"

/**
 * Checks the server at startup, then returns a client for it. It needs `/apply-template` and
 * `/tokenize`, and `/tokenize` must honour `parse_special`: the rendered probe template must
 * tokenize differently with special tokens off. Otherwise it throws
 * `UnsupportedModelServerError` naming what is missing, and no prompt is ever sent.
 */
export async function connectModelClient(
  config: ModelServerConfig,
  deps: ModelClientDeps & { signal?: AbortSignal } = {}
): Promise<ModelClient> {
  const baseUrl = loopbackBaseUrl(config.baseUrl)
  const doFetch = deps.fetch ?? fetch
  const rendered = await applyTemplate(
    doFetch,
    baseUrl,
    JSON.stringify({
      messages: [
        { role: "system", content: PROBE_TEXT },
        { role: "user", content: PROBE_TEXT },
      ],
      ...(config.chatTemplateKwargs === undefined
        ? {}
        : { chat_template_kwargs: canonicalize(config.chatTemplateKwargs) }),
    }),
    deps.signal
  )
  const special = await tokenize(
    doFetch,
    baseUrl,
    rendered,
    { addSpecial: false, parseSpecial: true },
    deps.signal
  )
  const literal = await tokenize(
    doFetch,
    baseUrl,
    rendered,
    { addSpecial: false, parseSpecial: false },
    deps.signal
  )
  if (
    special.length === literal.length &&
    special.every((id, i) => id === literal[i])
  ) {
    throw new UnsupportedModelServerError(
      "parse_special",
      "model server /tokenize ignores parse_special: the chat template's control tokens tokenize the same either way"
    )
  }
  return createModelClient(config, deps)
}

/**
 * The context size llama-server reports in `GET /props` (`default_generation_settings.n_ctx`).
 * Read it at startup and again after a reconnect, and pass it as `contextTokens`.
 */
export async function readContextTokens(
  baseUrl: string,
  deps: ModelClientDeps & { signal?: AbortSignal } = {}
): Promise<number> {
  const url = `${loopbackBaseUrl(baseUrl)}/props`
  const doFetch = deps.fetch ?? fetch
  let response: Response
  try {
    response = await doFetch(url, { signal: deps.signal })
  } catch (cause) {
    if (deps.signal?.aborted === true) throw abortedError(cause, deps.signal)
    throw new InferenceError("unreachable", null, "model server unreachable", {
      cause,
    })
  }
  if (!response.ok) {
    await response.body?.cancel().catch(ignore)
    throw new InferenceError(
      "http",
      response.status,
      `model server answered ${String(response.status)}`
    )
  }
  let props: unknown
  try {
    props = await response.json()
  } catch (cause) {
    throw new InferenceError(
      "malformed",
      response.status,
      "props is not JSON",
      {
        cause,
      }
    )
  }
  const settings = isRecord(props)
    ? props.default_generation_settings
    : undefined
  const nCtx = isRecord(settings) ? settings.n_ctx : undefined
  if (typeof nCtx !== "number" || !Number.isInteger(nCtx) || nCtx <= 0) {
    throw new InferenceError(
      "malformed",
      response.status,
      "props has no positive default_generation_settings.n_ctx"
    )
  }
  return nCtx
}

/** Reads the active local model id used to key model-dependent caches. */
export async function readModelId(
  baseUrl: string,
  deps: ModelClientDeps = {}
): Promise<string> {
  let response: Response
  try {
    response = await (deps.fetch ?? fetch)(
      `${loopbackBaseUrl(baseUrl)}/v1/models`
    )
  } catch (cause) {
    throw new Error("local model server is unreachable at /v1/models", {
      cause,
    })
  }
  if (!response.ok)
    throw new Error(
      `local model server answered ${String(response.status)} for /v1/models`
    )
  let value: unknown
  try {
    value = await response.json()
  } catch (cause) {
    throw new Error("local model server /v1/models response is not JSON", {
      cause,
    })
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("local model server /v1/models response is not an object")
  const data: unknown = Reflect.get(value, "data")
  const first: unknown = Array.isArray(data) ? data[0] : undefined
  const id: unknown =
    typeof first === "object" && first !== null && !Array.isArray(first)
      ? Reflect.get(first, "id")
      : undefined
  if (typeof id !== "string" || id.trim() === "")
    throw new Error("local model server /v1/models has no model id")
  return id
}
