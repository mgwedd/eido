import { getEnrolledPasskey } from "@/lib/auth/passkey"
import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateGateApiError,
  validateGateMessagesAllowlistPrepared,
  validateGateMessagesConversations,
  type GateMessagesAllowlist,
  type GateMessagesAllowlistCompletion,
  type GateMessagesAllowlistPrepared,
  type GateMessagesConversations,
} from "@eido/schemas"
import { canonicalize, sha256 } from "@/lib/approval/canonical"
import { toBase64url } from "@/lib/approval/challenge"
import { toAssertion } from "@/lib/approval/sign"

const CONVERSATIONS_URL = "/api/gate/messages/conversations"
const PREPARE_URL = "/api/gate/messages/conversations/prepare"
const COMPLETE_URL = "/api/gate/messages/conversations/complete"

/** The passkey prompt, injectable so tests need no browser. */
export type MessagesDevice = {
  getCredential(options: CredentialRequestOptions): Promise<Credential | null>
  rpId: string
}

export function browserMessagesDevice(): MessagesDevice {
  return { getCredential: getEnrolledPasskey, rpId: window.location.hostname }
}

/** What reading the conversation list ended in. */
export type ConversationsLoad =
  | { status: "ready"; value: GateMessagesConversations }
  | { status: "expired" }
  /** The Messages reader has no Full Disk Access on the Mac. */
  | { status: "no-access" }
  /** The reader, or the gate on the way to it, did not answer. */
  | { status: "unreachable" }

export async function loadConversations(
  signal?: AbortSignal
): Promise<ConversationsLoad> {
  let response: Response
  try {
    response = await tracedFetch(CONVERSATIONS_URL, {
      cache: "no-store",
      signal,
    })
  } catch {
    return { status: "unreachable" }
  }
  if (response.status === 401) return { status: "expired" }
  if (!response.ok) {
    const json: unknown = await response.json().catch(() => undefined)
    const error = validateGateApiError(json)
    return error.ok && error.value.code === "auth_failed"
      ? { status: "no-access" }
      : { status: "unreachable" }
  }
  try {
    const parsed = validateGateMessagesConversations(await response.json())
    return parsed.ok
      ? { status: "ready", value: parsed.value }
      : { status: "unreachable" }
  } catch {
    return { status: "unreachable" }
  }
}

const format = (options: Intl.DateTimeFormatOptions, date: Date): string =>
  new Intl.DateTimeFormat(undefined, options).format(date)

const startOfDay = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate())

/**
 * "Today 9:14 AM", "Yesterday", "Mon" within the last week, "Oct 3" within the year, else the
 * year. The device's own time zone decides what day it is.
 */
export function formatLastActivity(iso: string | null, now: Date): string {
  if (iso === null) return "No activity"
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return "No activity"
  const days = Math.round(
    (startOfDay(now).getTime() - startOfDay(at).getTime()) / 86_400_000
  )
  if (days <= 0) return `Today ${format({ timeStyle: "short" }, at)}`
  if (days === 1) return "Yesterday"
  if (days < 7) return format({ weekday: "short" }, at)
  if (at.getFullYear() === now.getFullYear())
    return format({ month: "short", day: "numeric" }, at)
  return String(at.getFullYear())
}

/** A prepared list that checked out on this device, ready to sign. */
export type PreparedAllowlist = {
  prepared: GateMessagesAllowlistPrepared
  challenge: Uint8Array<ArrayBuffer>
}

/** A failed step: a session that expired (401), or what to show. */
export type MessagesFailure =
  | { ok: false; expired: true }
  | { ok: false; expired?: undefined; message: string }

export type PrepareOutcome =
  { ok: true; value: PreparedAllowlist } | MessagesFailure

export type SignOutcome =
  | { ok: true }
  | { ok: false; expired?: undefined; cancelled: true }
  /** The gate did not accept the signature; nothing was stored. */
  | { ok: false; expired?: undefined; refused: true }
  | MessagesFailure

export const MESSAGES_FAILURES = {
  unreachable: "No answer from your Mac. Nothing changed.",
  unreadable: "eido's answer could not be read. Nothing changed.",
  noAccess:
    "The Messages reader has no Full Disk Access on the Mac. Nothing changed.",
  readerDown: "Can't reach the Messages reader on the Mac. Nothing changed.",
  unknownConversation:
    "A conversation in the choice is no longer on this Mac. Go back and review again.",
  mismatch: "eido prepared another choice, so nothing was signed.",
  cannotCheck: "eido can't check the signature right now. Nothing changed.",
  late: "This list waited too long, or the setting changed since. Nothing changed. Review it again.",
} as const

const failure = (message: string): MessagesFailure => ({
  ok: false,
  message,
})

async function post(
  url: string,
  body: unknown,
  errorFor: (code: string, status: number) => MessagesFailure | "refused",
  signal?: AbortSignal
): Promise<
  | { ok: true; json: unknown }
  | { ok: false; outcome: MessagesFailure | "refused" }
> {
  let response: Response
  try {
    response = await tracedFetch(url, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    })
  } catch {
    return { ok: false, outcome: failure(MESSAGES_FAILURES.unreachable) }
  }
  if (response.status === 401)
    return { ok: false, outcome: { ok: false, expired: true } }
  if (!response.ok) {
    const json: unknown = await response.json().catch(() => undefined)
    const error = validateGateApiError(json)
    if (error.ok)
      return { ok: false, outcome: errorFor(error.value.code, response.status) }
    // Tailscale serve answers 502 or 504 itself when the gate on the host is down.
    const gateDown = response.status === 502 || response.status === 504
    return {
      ok: false,
      outcome: gateDown
        ? failure(MESSAGES_FAILURES.unreachable)
        : failure(MESSAGES_FAILURES.unreadable),
    }
  }
  try {
    return { ok: true, json: await response.json() }
  } catch {
    return { ok: false, outcome: failure(MESSAGES_FAILURES.unreadable) }
  }
}

const canonicalText = (value: unknown) =>
  new TextDecoder().decode(canonicalize(value))

/**
 * Recomputes on this device what the gate should have prepared for `request` and returns the
 * challenge to sign, or undefined when the card binds anything else: the choice must be the
 * requested one to the last field, the payload hash must be the RFC 8785 hash of that request,
 * and the challenge the control-ceremony hash over those values.
 */
export async function checkedAllowlist(
  request: GateMessagesAllowlist,
  prepared: GateMessagesAllowlistPrepared
): Promise<PreparedAllowlist | undefined> {
  if (canonicalText(prepared.allowlist) !== canonicalText(request))
    return undefined
  const payloadHash = await sha256(canonicalize(request))
  const challenge = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      canonicalize([
        "eido.control.v1",
        "policy.set",
        "messages-conversations",
        prepared.id,
        payloadHash,
        prepared.nonce,
      ])
    )
  )
  if (
    payloadHash !== prepared.payloadHash ||
    toBase64url(challenge) !== prepared.challenge
  )
    return undefined
  return { prepared, challenge }
}

/** Asks the gate to prepare the signed ceremony over the whole new choice, and checks it. */
export async function prepareAllowlist(
  request: GateMessagesAllowlist,
  signal?: AbortSignal
): Promise<PrepareOutcome> {
  const prepare = await post(
    PREPARE_URL,
    { allowlist: request },
    (code, status) => {
      if (code === "auth_failed") return failure(MESSAGES_FAILURES.noAccess)
      if (code === "invalid_request")
        return failure(MESSAGES_FAILURES.unknownConversation)
      return status >= 500
        ? failure(MESSAGES_FAILURES.readerDown)
        : failure(MESSAGES_FAILURES.unreadable)
    },
    signal
  )
  if (!prepare.ok)
    return prepare.outcome === "refused"
      ? failure(MESSAGES_FAILURES.unreadable)
      : prepare.outcome
  const prepared = validateGateMessagesAllowlistPrepared(prepare.json)
  if (!prepared.ok) return failure(MESSAGES_FAILURES.unreadable)
  const checked = await checkedAllowlist(request, prepared.value)
  return checked === undefined
    ? failure(MESSAGES_FAILURES.mismatch)
    : { ok: true, value: checked }
}

/**
 * Signs the checked list with the device passkey and asks the gate to store it. The gate
 * replaces the allowed list only when the signature verifies over exactly this list. `signal`
 * cancels the passkey prompt only, so a sent request always gets its true answer.
 */
export async function signAllowlist(
  list: PreparedAllowlist,
  device: MessagesDevice,
  signal?: AbortSignal
): Promise<SignOutcome> {
  let credential: Credential | null
  try {
    credential = await device.getCredential({
      publicKey: {
        challenge: list.challenge.buffer,
        rpId: device.rpId,
        userVerification: "required",
        timeout: 60_000,
      },
      signal,
    })
  } catch {
    return { ok: false, cancelled: true }
  }
  const assertion =
    credential instanceof PublicKeyCredential
      ? toAssertion(credential)
      : undefined
  // Cancel after the prompt returned still wins; once the request is sent it is not withdrawn.
  if (assertion === undefined || signal?.aborted === true)
    return { ok: false, cancelled: true }

  const completion: GateMessagesAllowlistCompletion = {
    allowlist: list.prepared.allowlist,
    authorization: {
      id: list.prepared.id,
      nonce: list.prepared.nonce,
      assertion,
    },
  }
  const complete = await post(COMPLETE_URL, completion, (code, status) =>
    code === "already_decided"
      ? "refused"
      : code === "stale"
        ? failure(MESSAGES_FAILURES.late)
        : status === 503
          ? failure(MESSAGES_FAILURES.cannotCheck)
          : failure(MESSAGES_FAILURES.unknownConversation)
  )
  if (!complete.ok)
    return complete.outcome === "refused"
      ? { ok: false, refused: true }
      : complete.outcome
  const saved: unknown = complete.json
  return typeof saved === "object" &&
    saved !== null &&
    "saved" in saved &&
    saved.saved === true
    ? { ok: true }
    : failure(MESSAGES_FAILURES.unreadable)
}
