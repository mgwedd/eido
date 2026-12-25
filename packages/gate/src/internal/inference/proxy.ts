import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import {
  findPrivate,
  foldText,
  mentionsSecret,
  validateGateInferenceRemoteReply,
  validateGateInferenceRemoteRequest,
} from "@eido/schemas"
import type {
  GateApiError,
  GateInferenceRemoteReply,
  GateInferenceRemoteRequest,
  InferenceBucket,
  InferenceTaskKind,
  InferenceVendor,
} from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import type { VendorAnswer } from "../health/seen"
import { apiError } from "../http"
import type { Log, Reply } from "../http"
import { allowAttempt } from "../rate-limit"
import type { RateState, RateWindow } from "../rate-limit"
import { isDeterministicSensitive } from "../sensitivity"
import type { SensitivityConfig } from "../sensitivity"
import type { Vault } from "../vault/vault"
import {
  PROTON_MAIL_KIND,
  PROTON_MAIL_VENDORS,
  REMOTE_ELIGIBLE_KINDS,
  approvedInferenceRoutes,
  isProtonMailBucket,
} from "./assignments"
import { HeadroomTimeout, headroomExchange, resolveMarkers } from "./headroom"
import type { HeadroomAddress } from "./headroom"
import { maskTexts, restoreJson } from "./masking"
import { vendorKeyEntry } from "./vendor-key"
import { outgoingTexts, parseVendorReply, vendorRequest } from "./vendors"
import type { VendorReply, VendorRequest } from "./vendors"

// `POST /inference/remote` (#1056, ADR 0012 decisions 5 to 7): the one place a prompt leaves the
// Mac. Core names a task kind and sends plain strings; the gate decides, adds the vendor key it
// alone holds, calls the vendor, and writes one `inference.remote` audit row for the call, sent
// or refused. A refusal sends nothing. No prompt, reply or key text reaches the audit row, an
// error body or the log: the row holds hashes and counts.

type Limits = {
  /** Most UTF-8 bytes of message text in one call. */
  maxMessageBytes: number
  /** Most calls in one fixed one-hour window, counted from the gate's start. */
  perHour: number
}

/** The per-kind limits in code (ADR 0012 decision 5). A remote-eligible kind needs an entry. */
const LIMITS: Readonly<Partial<Record<InferenceTaskKind, Limits>>> = {
  "ask.plan": { maxMessageBytes: 4 * 1024, perHour: 60 },
  // One section of a Proton mail thread: core's section budget is 2,000 tokens at three
  // characters each, so this holds a whole section of any script.
  "digest.summarize": { maxMessageBytes: 24 * 1024, perHour: 60 },
}

/** Most bytes of system text plus schema instruction around the messages. */
export const MAX_FRAMING_BYTES = 32 * 1024
const HOUR_MS = 60 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 60_000
/** A vendor reply larger than this is read as a failure: no reply the schema allows is this large. */
const MAX_VENDOR_REPLY_BYTES = 2 * 1024 * 1024
/**
 * UTF-8 bytes per token for the `maxInputTokens` filter. The gate has no tokenizer, and real
 * text runs 3 to 4 bytes per token, so three over-counts and the filter errs toward refusing.
 */
const BYTES_PER_TOKEN = 3

export type RefusalReason =
  | "kind_not_eligible"
  | "no_assignment"
  | "no_key"
  | "too_large"
  | "over_token_limit"
  | "rate_limited"
  | "sensitive"
  | "routes_unverified"
type FailureReason = "vendor_error" | "timeout" | "invalid_reply"

const REFUSALS: Readonly<
  Record<RefusalReason, { status: number; message: string }>
> = {
  kind_not_eligible: {
    status: 403,
    message: "this task kind may not be sent to a remote vendor",
  },
  no_assignment: {
    status: 403,
    message: "no signed bucket sends this task kind to a vendor",
  },
  no_key: { status: 403, message: "the gate holds no key for this vendor" },
  too_large: {
    status: 413,
    message: "the request is larger than this task kind may send",
  },
  over_token_limit: {
    status: 413,
    message: "the request is over the bucket's input token limit",
  },
  rate_limited: {
    status: 429,
    message: "this task kind reached its hourly limit for remote calls",
  },
  sensitive: {
    status: 403,
    message: "the request matches the sensitivity rules and stays local",
  },
  routes_unverified: {
    status: 503,
    message: "the signed bucket list cannot be verified",
  },
}

const FAILURES: Readonly<
  Record<FailureReason, { status: number; message: string }>
> = {
  vendor_error: { status: 502, message: "the vendor did not answer correctly" },
  timeout: { status: 504, message: "the vendor did not answer in time" },
  invalid_reply: {
    status: 502,
    message: "the vendor's reply was not in the expected shape",
  },
}

function refusalReply(reason: RefusalReason): Reply {
  const body: GateApiError = {
    code: "remote_refused",
    reason,
    message: REFUSALS[reason].message,
  }
  return { status: REFUSALS[reason].status, body }
}

function failureReply(reason: FailureReason): Reply {
  const body: GateApiError = {
    code: "remote_failed",
    reason,
    message: FAILURES[reason].message,
  }
  return { status: FAILURES[reason].status, body }
}

type HeadroomUse = "off" | "used" | "unavailable"

/** What one audit row holds. Hashes and counts only. */
type CallRecord = {
  kind: InferenceTaskKind
  bucket: string | null
  vendor: string | null
  model: string | null
  requestSha256: string
  replySha256: string | null
  inputTokens: number | null
  outputTokens: number | null
  startedAt: string
  durationMs: number
  outcome: string
  headroom: HeadroomUse
  headroomRetrievals: number
}

/**
 * Writes the call's row in `inference_remote_calls` and the `inference.remote` audit row whose
 * detail hash covers exactly those fields, in one transaction.
 */
function writeRecord(db: DatabaseSync, call: CallRecord): void {
  db.exec("BEGIN IMMEDIATE")
  try {
    const { seq } = append(db, {
      actor: "data-plane",
      action: "inference.remote",
      target: call.kind,
      detailHash: payloadHash(call),
    })
    db.prepare(
      `INSERT INTO inference_remote_calls (audit_seq, kind, bucket, vendor, model, request_sha256,
         reply_sha256, input_tokens, output_tokens, started_at, duration_ms, outcome, headroom,
         headroom_retrievals) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      seq,
      call.kind,
      call.bucket,
      call.vendor,
      call.model,
      call.requestSha256,
      call.replySha256,
      call.inputTokens,
      call.outputTokens,
      call.startedAt,
      call.durationMs,
      call.outcome,
      call.headroom,
      call.headroomRetrievals
    )
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

type Vendor = Extract<InferenceBucket["provider"], { vendor: string }>

type Plan =
  | {
      ok: true
      bucket: InferenceBucket
      provider: Vendor
      limits: Limits
      /** What the vendor gets: the request itself, or its masked copy for Proton mail. */
      outgoing: GateInferenceRemoteRequest
      /** Turns the vendor's reply text back into what core asked about. */
      restore: (text: string) => string
    }
  | { ok: false; reason: RefusalReason; bucket?: string }

function isVendor(provider: InferenceBucket["provider"]): provider is Vendor {
  return typeof provider !== "string"
}

const bytes = (text: string) => Buffer.byteLength(text, "utf8")

/**
 * Whether a bucket is for this request. A request about Proton mail goes only to the Proton mail
 * bucket, and that bucket takes nothing else, so neither can stand in for the other.
 */
function takes(
  bucket: InferenceBucket,
  request: GateInferenceRemoteRequest
): boolean {
  return (
    bucket.kinds.includes(request.kind) &&
    (request.origin !== undefined) === isProtonMailBucket(bucket)
  )
}

/** Whether `vendor` may get this request, asked again here though the signed list was checked. */
function vendorMayTake(
  vendor: Vendor["vendor"],
  request: GateInferenceRemoteRequest
): boolean {
  return request.origin === undefined
    ? REMOTE_ELIGIBLE_KINDS.includes(request.kind)
    : PROTON_MAIL_VENDORS.includes(vendor)
}

/** The masked copy of a Proton mail request and the way back; any other request goes as it is. */
function prepareOutgoing(
  request: GateInferenceRemoteRequest,
  sensitivity: SensitivityConfig
): Pick<Extract<Plan, { ok: true }>, "outgoing" | "restore"> {
  const { origin, ...rest } = request
  if (origin === undefined)
    return { outgoing: request, restore: (text) => text }
  const masked = maskTexts(
    request.messages.map((message) => message.content),
    origin.names,
    sensitivity.patterns
  )
  return {
    outgoing: {
      ...rest,
      messages: request.messages.map((message, index) => ({
        role: message.role,
        content: masked.texts[index] ?? "",
      })),
    },
    restore: (text) =>
      request.jsonSchema === undefined
        ? masked.restore(text)
        : restoreJson(text, masked.restore),
  }
}

/** What `maskTexts` puts in place of a thing it hid. */
const STAND_IN = /[A-Z]+_[A-Z]{6}/g

/**
 * Whether a text holds a password or a sign-in code, by the finder everything that leaves the Mac
 * goes through (ADR 0023). No signed list lets one out. The messages are read together too, since
 * the words that give a code away may stand in the one before it.
 */
function holdsSecret(request: GateInferenceRemoteRequest, masked: boolean) {
  const messages = request.messages.map((message) => message.content)
  return [...outgoingTexts(request), messages.join("\n")].some((text) =>
    findPrivate(text, { hide: [], terms: {} }).stretches.some(
      ({ kind, value }) =>
        kind === "secret" &&
        /[\p{L}\p{N}]/u.test(masked ? value.replace(STAND_IN, "") : value)
    )
  )
}

/**
 * Whether the owner's own words speak of a password, a PIN, a code, a sign-in or a key at all. A
 * question can hold one in a way no finder tells from other words ("is velvetorchard still our wifi
 * password?"), so it is answered on the Mac. The system text is eido's own and says such words
 * itself.
 */
const speaksOfSecret = ({ messages }: GateInferenceRemoteRequest): boolean =>
  messages.some(
    ({ content }) =>
      mentionsSecret(content) || /\bkeys?\b/iu.test(foldText(content))
  )

/**
 * The refusals that need no I/O, in order: the kind, the signed list, the assignment, the
 * bucket's token filter, the named step, the size, then passwords and the sensitivity rules. The
 * first bucket that lists the kind and whose filter the request fits is the match; a filter only
 * narrows. The last two run on the text as it would be sent: for Proton mail that is after masking, so what they still
 * match is a pattern masking missed or a health, legal or money term, and that mail stays local.
 */
function plan(
  db: DatabaseSync,
  request: GateInferenceRemoteRequest,
  sensitivity: SensitivityConfig
): Plan {
  const limits = LIMITS[request.kind]
  const eligible =
    request.origin === undefined
      ? REMOTE_ELIGIBLE_KINDS.includes(request.kind)
      : request.kind === PROTON_MAIL_KIND
  if (!eligible || limits === undefined)
    return { ok: false, reason: "kind_not_eligible" }
  let buckets: readonly InferenceBucket[]
  try {
    buckets = approvedInferenceRoutes(db).buckets
  } catch {
    return { ok: false, reason: "routes_unverified" }
  }
  const listing = buckets.filter((bucket) => takes(bucket, request))
  if (listing.length === 0) return { ok: false, reason: "no_assignment" }
  const texts = outgoingTexts(request)
  const messageBytes = request.messages.reduce(
    (sum, message) => sum + bytes(message.content),
    0
  )
  const totalBytes = texts.reduce((sum, text) => sum + bytes(text), 0)
  const tokens = Math.ceil(totalBytes / BYTES_PER_TOKEN)
  const bucket = listing.find(
    (candidate) =>
      candidate.maxInputTokens === undefined ||
      tokens <= candidate.maxInputTokens
  )
  if (bucket === undefined) return { ok: false, reason: "over_token_limit" }
  // Step 0 is the bucket's `provider`, step n is `escalateTo[n - 1]`. A step the bucket lacks, or
  // one that is not a vendor, is no assignment: the gate never names a vendor of its own accord.
  const provider = [bucket.provider, ...(bucket.escalateTo ?? [])][
    request.step ?? 0
  ]
  if (
    provider === undefined ||
    !isVendor(provider) ||
    !vendorMayTake(provider.vendor, request)
  )
    return { ok: false, reason: "no_assignment", bucket: bucket.name }
  if (
    messageBytes > limits.maxMessageBytes ||
    totalBytes - messageBytes > MAX_FRAMING_BYTES
  )
    return { ok: false, reason: "too_large", bucket: bucket.name }
  const { outgoing, restore } = prepareOutgoing(request, sensitivity)
  if (
    holdsSecret(outgoing, request.origin !== undefined) ||
    (request.origin === undefined && speaksOfSecret(request)) ||
    outgoingTexts(outgoing).some((text) =>
      isDeterministicSensitive(text, sensitivity)
    )
  )
    return { ok: false, reason: "sensitive", bucket: bucket.name }
  return { ok: true, bucket, provider, limits, outgoing, restore }
}

type Exchange =
  | { kind: "reply"; status: number; text: string }
  | { kind: "timeout" }
  | { kind: "error" }

async function readCapped(response: Response): Promise<string | undefined> {
  if (response.body === null) return ""
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > MAX_VENDOR_REPLY_BYTES) {
      await reader.cancel()
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString("utf8")
}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  )
}

type Interpreted =
  | { ok: true; reply: VendorReply }
  | {
      ok: false
      reason: FailureReason
      /** Set when only the owner can put it right with the vendor. */
      owner?: "key_refused" | "no_credit"
    }

/**
 * Whether a refusal is about the owner's key or the money behind it. The vendors say "no credit"
 * differently: a 402, a 429 with `insufficient_quota`, or a 400 whose message names the credit
 * balance. The text is only looked at for those words; it is never kept or logged.
 */
function ownerMustAct(
  status: number,
  text: string
): "key_refused" | "no_credit" | undefined {
  if (
    status === 402 ||
    (status === 429 && text.includes("insufficient_quota")) ||
    (status === 400 && text.includes("credit balance is too low"))
  )
    return "no_credit"
  return status === 401 || status === 403 || text.includes("API_KEY_INVALID")
    ? "key_refused"
    : undefined
}

/** A vendor's answer to a result: the status, then the body's shape. */
function interpret(vendor: Vendor["vendor"], exchange: Exchange): Interpreted {
  if (exchange.kind === "timeout") return { ok: false, reason: "timeout" }
  if (exchange.kind === "error") return { ok: false, reason: "vendor_error" }
  if (exchange.status < 200 || exchange.status >= 300) {
    const owner = ownerMustAct(exchange.status, exchange.text)
    return {
      ok: false,
      reason: "vendor_error",
      ...(owner === undefined ? {} : { owner }),
    }
  }
  let body: unknown
  try {
    body = JSON.parse(exchange.text)
  } catch {
    return { ok: false, reason: "invalid_reply" }
  }
  const reply = parseVendorReply(vendor, body)
  return reply === undefined
    ? { ok: false, reason: "invalid_reply" }
    : { ok: true, reply }
}

export type RemoteInferenceOptions = {
  db: DatabaseSync
  /** The gate vault that holds the vendor keys. */
  vault?: Vault
  /** Finds a vendor's key for one call, where it is not simply in `vault` (ADR 0021). */
  vendorKey?: (vendor: InferenceVendor) => Promise<string | undefined>
  /** The current sensitivity config; read per call because the owner can change it. */
  sensitivity: () => SensitivityConfig
  /** Where Headroom answers, for buckets with `headroomProxy`. */
  headroom: HeadroomAddress
  log: Log
  fetch?: typeof fetch
  now?: () => number
  timeoutMs?: number
  /** Told how each vendor answered, for the doctor. */
  onVendor?: (vendor: InferenceVendor, answer: VendorAnswer) => void
  /** The rate windows; shared so tests can see them, otherwise one fresh map. */
  rate?: RateState
}

/** Handles one parsed `POST /inference/remote` body. */
export type RemoteInference = (body: unknown) => Promise<Reply>

type Outcome = {
  result: Interpreted
  headroom: HeadroomUse
  retrievals: number
  text?: string
}

export function createRemoteInference(
  options: RemoteInferenceOptions
): RemoteInference {
  const fetchVendor = options.fetch ?? fetch
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const rate: RateState = options.rate ?? new Map<string, RateWindow>()

  async function direct(
    vendor: Vendor["vendor"],
    vendorReq: VendorRequest
  ): Promise<Interpreted> {
    let exchange: Exchange
    try {
      const response = await fetchVendor(
        `https://${vendorReq.host}${vendorReq.path}`,
        {
          method: "POST",
          headers: vendorReq.headers,
          body: vendorReq.body,
          // A redirect would carry the key header to another host.
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        }
      )
      const text = await readCapped(response)
      exchange =
        text === undefined
          ? { kind: "error" }
          : { kind: "reply", status: response.status, text }
    } catch (error) {
      exchange = isTimeout(error) ? { kind: "timeout" } : { kind: "error" }
    }
    return interpret(vendor, exchange)
  }

  async function send(
    provider: Vendor,
    headroomProxy: boolean,
    vendorReq: VendorRequest,
    sent: readonly string[]
  ): Promise<Outcome> {
    if (!headroomProxy)
      return {
        result: await direct(provider.vendor, vendorReq),
        headroom: "off",
        retrievals: 0,
      }
    const unavailable = async (): Promise<Outcome> => ({
      result: await direct(provider.vendor, vendorReq),
      headroom: "unavailable",
      retrievals: 0,
    })
    let exchange: Exchange
    try {
      const answer = await headroomExchange(options.headroom, {
        method: "POST",
        path: vendorReq.path,
        headers: vendorReq.headers,
        body: vendorReq.body,
        timeoutMs,
      })
      exchange = { kind: "reply", status: answer.status, text: answer.text }
    } catch (error) {
      // A timeout means Headroom took the request, so a resend could be billed twice.
      if (!(error instanceof HeadroomTimeout)) return unavailable()
      exchange = { kind: "timeout" }
    }
    const result = interpret(provider.vendor, exchange)
    if (!result.ok) return { result, headroom: "used", retrievals: 0 }
    const resolved = await resolveMarkers(
      options.headroom,
      result.reply.text,
      sent,
      timeoutMs
    )
    if (!resolved.ok) return unavailable()
    return {
      result,
      headroom: "used",
      retrievals: resolved.retrievals,
      text: resolved.text,
    }
  }

  return async (value) => {
    const parsed = validateGateInferenceRemoteRequest(value)
    if (!parsed.ok)
      return apiError(
        400,
        "invalid_request",
        "the request is not a valid remote inference request"
      )
    const request = parsed.value
    let requestSha256: string
    try {
      requestSha256 = payloadHash(request)
    } catch {
      return apiError(
        400,
        "invalid_request",
        "the request holds text that cannot be hashed"
      )
    }
    const startMs = now()
    const base = {
      kind: request.kind,
      requestSha256,
      startedAt: new Date(startMs).toISOString(),
    }
    const finish = (
      call: Omit<
        CallRecord,
        "kind" | "requestSha256" | "startedAt" | "durationMs"
      >
    ) => {
      const record: CallRecord = {
        ...base,
        durationMs: Math.max(0, now() - startMs),
        ...call,
      }
      writeRecord(options.db, record)
      const [status = "ok", reason = null] = record.outcome.split(":")
      options.log(
        "inference.remote",
        {
          target: record.vendor ?? "none",
          kind: record.kind,
          status,
          reason,
          headroom: record.headroom,
          ms: record.durationMs,
        },
        status === "ok" ? "info" : "warn"
      )
    }
    type Named = { bucket: string; vendor?: string; model?: string }
    const refuse = (reason: RefusalReason, named?: Named): Reply => {
      finish({
        bucket: named?.bucket ?? null,
        vendor: named?.vendor ?? null,
        model: named?.model ?? null,
        replySha256: null,
        inputTokens: null,
        outputTokens: null,
        outcome: `refused:${reason}`,
        headroom: "off",
        headroomRetrievals: 0,
      })
      return refusalReply(reason)
    }

    const decision = plan(options.db, request, options.sensitivity())
    if (!decision.ok)
      return refuse(
        decision.reason,
        decision.bucket === undefined ? undefined : { bucket: decision.bucket }
      )
    const { bucket, provider, limits, outgoing, restore } = decision
    const named = {
      bucket: bucket.name,
      vendor: provider.vendor,
      model: provider.model,
    }

    let key: string | undefined
    try {
      key = await (options.vendorKey === undefined
        ? options.vault?.get(vendorKeyEntry(provider.vendor))
        : options.vendorKey(provider.vendor))
    } catch {
      key = undefined
    }
    if (key === undefined) return refuse("no_key", named)
    if (
      !allowAttempt(
        rate,
        `remote:${request.kind}`,
        now(),
        limits.perHour,
        HOUR_MS
      )
    )
      return refuse("rate_limited", named)

    const vendorReq = vendorRequest(
      provider.vendor,
      provider.model,
      outgoing,
      key
    )
    const outcome = await send(
      provider,
      provider.headroomProxy === true,
      vendorReq,
      outgoingTexts(outgoing)
    )
    const audit = {
      ...named,
      headroom: outcome.headroom,
      headroomRetrievals: outcome.retrievals,
    }
    const failed = (reason: FailureReason) => {
      finish({
        ...audit,
        replySha256: null,
        inputTokens: null,
        outputTokens: null,
        outcome: `failed:${reason}`,
      })
      return failureReply(reason)
    }
    options.onVendor?.(
      provider.vendor,
      outcome.result.ok ? "ok" : (outcome.result.owner ?? "failed")
    )
    if (!outcome.result.ok) return failed(outcome.result.reason)
    const text = restore(outcome.text ?? outcome.result.reply.text)
    const { inputTokens, outputTokens } = outcome.result.reply
    const reply: GateInferenceRemoteReply = {
      text,
      bucket: bucket.name,
      vendor: provider.vendor,
      model: provider.model,
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
    }
    if (!validateGateInferenceRemoteReply(reply).ok)
      return failed("invalid_reply")
    finish({
      ...audit,
      replySha256: createHash("sha256").update(text, "utf8").digest("hex"),
      inputTokens: inputTokens ?? null,
      outputTokens: outputTokens ?? null,
      outcome: "ok",
    })
    return { status: 200, body: reply }
  }
}
