import type { InferenceVendor } from "@eido/schemas"
import type { VendorAnswer } from "../health/seen"
import {
  HeadroomTimeout,
  HeadroomUnreachable,
  headroomExchange,
  resolveMarkers,
} from "./headroom"
import type { HeadroomAddress } from "./headroom"
import { parseVendorReply } from "./vendors"
import type { VendorReply, VendorRequest } from "./vendors"

// One call to a vendor, over the network or through the owner's local Headroom (ADR 0012,
// decisions 6 and 7), and what came of it. It decides nothing: `outside.ts` already has.

/** A vendor reply larger than this is read as a failure: no answer is this large. */
const MAX_REPLY_BYTES = 2 * 1024 * 1024

export type FailureReason =
  | "vendor_error"
  /** The provider turned the owner's key down. */
  | "key_refused"
  | "timeout"
  | "invalid_reply"
  /** The rules changed after a first try, so it was not sent once more. */
  | "not_open"
export type HeadroomUse = "off" | "used" | "unavailable"

type Exchange =
  | { kind: "reply"; status: number; text: string }
  | { kind: "timeout" }
  | { kind: "error" }

type Interpreted =
  | { ok: true; reply: VendorReply }
  | {
      ok: false
      reason: FailureReason
      /** Set when only the owner can put it right with the vendor, or by picking another model. */
      owner?: OwnerMustAct
    }

type OwnerMustAct = Exclude<VendorAnswer, "ok" | "failed">

/**
 * Whether a refusal is about the money behind the owner's key or the model they picked. The
 * vendors say "no credit" differently: a 402, a 429 with `insufficient_quota`, or a 400 whose
 * message names the credit balance. The text is only looked at for those words; it is never kept
 * or logged.
 */
function ownerMustAct({
  status,
  text,
}: Extract<Exchange, { kind: "reply" }>): OwnerMustAct | undefined {
  if (
    status === 402 ||
    (status === 429 && text.includes("insufficient_quota")) ||
    (status === 400 && text.includes("credit balance is too low"))
  )
    return "no_credit"
  // The address of a request is fixed in code, so the model's name is all that can be unknown.
  return status === 404 ? "no_such_model" : undefined
}

export type VendorOutcome = {
  result: Interpreted
  headroom: HeadroomUse
  retrievals: number
  /** The reply's text once Headroom's markers in it are resolved. */
  text?: string
}

async function readCapped(response: Response): Promise<string | undefined> {
  if (response.body === null) return ""
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > MAX_REPLY_BYTES) {
      await reader.cancel()
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString("utf8")
}

const isTimeout = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === "TimeoutError" || error.name === "AbortError")

/** One request to a vendor's own host. A redirect would carry the key header to another one. */
export async function exchange(
  fetchVendor: typeof fetch,
  { host, path }: Pick<VendorRequest, "host" | "path">,
  init: Pick<RequestInit, "method" | "headers" | "body">,
  signal: AbortSignal
): Promise<Exchange> {
  try {
    const response = await fetchVendor(`https://${host}${path}`, {
      ...init,
      redirect: "error",
      signal,
    })
    const text = await readCapped(response)
    return text === undefined
      ? { kind: "error" }
      : { kind: "reply", status: response.status, text }
  } catch (error) {
    return isTimeout(error) ? { kind: "timeout" } : { kind: "error" }
  }
}

/** Google answers a key it does not know with 400, and names the reason in the body. */
const refusesKey = ({ status, text }: { status: number; text: string }) =>
  status === 401 ||
  status === 403 ||
  (status === 400 && text.includes("API_KEY_INVALID"))

/** The JSON body of an exchange that went well, or why there is none. */
export function bodyOf(
  answer: Exchange
): { ok: true; body: unknown } | { ok: false; reason: FailureReason } {
  if (answer.kind === "timeout") return { ok: false, reason: "timeout" }
  if (answer.kind === "error") return { ok: false, reason: "vendor_error" }
  if (refusesKey(answer)) return { ok: false, reason: "key_refused" }
  if (answer.status < 200 || answer.status >= 300)
    return { ok: false, reason: "vendor_error" }
  try {
    return { ok: true, body: JSON.parse(answer.text) }
  } catch {
    return { ok: false, reason: "invalid_reply" }
  }
}

function interpret(vendor: InferenceVendor, answer: Exchange): Interpreted {
  const read = bodyOf(answer)
  if (!read.ok) {
    const owner =
      read.reason === "key_refused"
        ? read.reason
        : answer.kind === "reply"
          ? ownerMustAct(answer)
          : undefined
    return owner === undefined ? read : { ...read, owner }
  }
  const reply = parseVendorReply(vendor, read.body)
  return reply === undefined
    ? { ok: false, reason: "invalid_reply" }
    : { ok: true, reply }
}

export type VendorCallOptions = {
  fetch: typeof fetch
  /** How long one try may take. */
  tryMs: number
  /** Ends the whole call: every try, and what Headroom is asked for between them. */
  signal: AbortSignal
  headroom?: HeadroomAddress | undefined
  /** Asked right before a request goes to the provider after Headroom had it. */
  maySendAgain: () => boolean
}

/**
 * `sent` is the text of the request: Headroom may only hand back a piece of it. The first request
 * leaves before this gives control back, so nothing can change between the caller's checks and it.
 */
export async function callVendor(
  request: VendorRequest,
  sent: readonly string[],
  options: VendorCallOptions
): Promise<VendorOutcome> {
  const { vendor, path, headers, body } = request
  const { headroom } = options
  const oneTry = () =>
    AbortSignal.any([options.signal, AbortSignal.timeout(options.tryMs)])
  const direct = async (use: HeadroomUse): Promise<VendorOutcome> => ({
    result: interpret(
      vendor,
      await exchange(
        options.fetch,
        request,
        { method: "POST", headers, body },
        oneTry()
      )
    ),
    headroom: use,
    retrievals: 0,
  })
  const again = async (): Promise<VendorOutcome> => {
    const reason = options.signal.aborted
      ? "timeout"
      : options.maySendAgain()
        ? undefined
        : "not_open"
    return reason === undefined
      ? direct("unavailable")
      : {
          result: { ok: false, reason },
          headroom: "unavailable",
          retrievals: 0,
        }
  }
  // Headroom has no route for Lumo.
  if (headroom === undefined || vendor === "lumo") return direct("off")
  const signal = oneTry()
  let answer: Exchange
  try {
    const { status, text } = await headroomExchange(headroom, {
      method: "POST",
      path,
      headers,
      body,
      signal,
    })
    answer = { kind: "reply", status, text }
  } catch (error) {
    if (error instanceof HeadroomUnreachable) return again()
    // Headroom may have taken the request, so a resend could be billed twice.
    answer = { kind: error instanceof HeadroomTimeout ? "timeout" : "error" }
  }
  const result = interpret(vendor, answer)
  if (!result.ok) return { result, headroom: "used", retrievals: 0 }
  const resolved = await resolveMarkers(
    headroom,
    result.reply.text,
    sent,
    signal
  )
  if (!resolved.ok) return again()
  return {
    result,
    headroom: "used",
    retrievals: resolved.retrievals,
    text: resolved.text,
  }
}
