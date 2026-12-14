import { getEnrolledPasskey } from "@/lib/auth/passkey-get"
import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateGateApiError,
  validateGateMessagesAllowlistPrepared,
  validateGateMessagesConversations,
  type GateMessagesAllowlist,
  type GateMessagesAllowlistCompletion,
  type GateMessagesAllowlistPrepared,
  type GateMessagesConversations,
  type MessagesConversation,
} from "@eido/schemas"
import { canonicalize, sha256 } from "@/lib/approval/canonical"
import { toBase64url } from "@/lib/approval/challenge"
import { toAssertion } from "@/lib/approval/sign"

const CONVERSATIONS_URL = "/api/gate/messages/conversations"
const PREPARE_URL = "/api/gate/messages/conversations/prepare"
const COMPLETE_URL = "/api/gate/messages/conversations/complete"

export const MESSAGES_PICKER_URL = "/admin/connectors/messages"
export const MESSAGES_REVIEW_URL = "/admin/connectors/messages/review"
/** The picker shows its saved line once when it is opened with this search. */
export const MESSAGES_SAVED_SEARCH = "?saved=1"

/** One conversation as the picker lists it, with whether the signed list holds it. */
export type ConversationEntry =
  GateMessagesConversations["conversations"][number]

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
  | { status: "ready"; conversations: readonly ConversationEntry[] }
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
      ? { status: "ready", conversations: parsed.value.conversations }
      : { status: "unreachable" }
  } catch {
    return { status: "unreachable" }
  }
}

/** The guids of the conversations the signed list holds. */
export function signedGuids(
  entries: readonly ConversationEntry[]
): ReadonlySet<string> {
  return new Set(
    entries.filter((entry) => entry.approved).map((e) => e.conversation.guid)
  )
}

/** How a conversation differs between the signed list and the edited one. */
export type RowChange = "keeping" | "adding" | "removing" | "none"

export function rowChange(signed: boolean, selected: boolean): RowChange {
  if (signed) return selected ? "keeping" : "removing"
  return selected ? "adding" : "none"
}

export type ListChange = { adding: number; removing: number }

export function listChange(
  signed: ReadonlySet<string>,
  selected: ReadonlySet<string>
): ListChange {
  let adding = 0
  for (const guid of selected) if (!signed.has(guid)) adding += 1
  let removing = 0
  for (const guid of signed) if (!selected.has(guid)) removing += 1
  return { adding, removing }
}

export const differs = (change: ListChange) =>
  change.adding > 0 || change.removing > 0

/** "2 to add · 1 to remove", or "No changes". */
export function changeText(change: ListChange): string {
  return differs(change)
    ? `${change.adding} to add · ${change.removing} to remove`
    : "No changes"
}

/** The list to sign: the entries the reader reports now that are selected, in the reader's order. */
export function allowlistFrom(
  entries: readonly ConversationEntry[],
  selected: ReadonlySet<string>
): GateMessagesAllowlist {
  return {
    conversations: entries
      .map((entry) => entry.conversation.guid)
      .filter((guid) => selected.has(guid)),
  }
}

/** One row of the review: a conversation the signed or the requested list holds, and what changes. */
export type ReviewRow = {
  conversation: MessagesConversation
  change: RowChange
}

/** Every conversation either list holds, in the reader's order, with its change. */
export function reviewRows(
  entries: readonly ConversationEntry[],
  requested: GateMessagesAllowlist
): ReviewRow[] {
  const asked = new Set(requested.conversations)
  return entries
    .map((entry) => ({
      conversation: entry.conversation,
      change: rowChange(entry.approved, asked.has(entry.conversation.guid)),
    }))
    .filter((row) => row.change !== "none")
}

/** The handles of a conversation, as the picker names it when it has no group name. */
export function handlesOf(conversation: MessagesConversation): string {
  return conversation.participants.length > 0
    ? conversation.participants.join(", ")
    : (conversation.displayName ?? conversation.guid)
}

const pad = (value: number) => String(value).padStart(2, "0")
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const

const startOfDay = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate())

/**
 * "Today 09:14", "Yesterday", "Mon" within the last week, "3 Oct" within the year, else the
 * year. The device's own time zone decides what day it is.
 */
export function formatLastActivity(iso: string | null, now: Date): string {
  if (iso === null) return "No activity"
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return "No activity"
  const days = Math.round(
    (startOfDay(now).getTime() - startOfDay(at).getTime()) / 86_400_000
  )
  if (days <= 0) return `Today ${pad(at.getHours())}:${pad(at.getMinutes())}`
  if (days === 1) return "Yesterday"
  if (days < 7) return WEEKDAYS[at.getDay()] ?? ""
  if (at.getFullYear() === now.getFullYear())
    return `${at.getDate()} ${MONTHS[at.getMonth()] ?? ""}`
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
  | { ok: false; expired?: undefined; unreachable: boolean; message: string }

export type PrepareOutcome =
  { ok: true; value: PreparedAllowlist } | MessagesFailure

export type SignOutcome =
  | { ok: true }
  | { ok: false; expired?: undefined; cancelled: true }
  /** The gate did not accept the signature; nothing was stored. */
  | { ok: false; expired?: undefined; refused: true }
  | MessagesFailure

export const MESSAGES_FAILURES = {
  unreachable: "Can't reach the gate on the host. Nothing was changed.",
  unreadable: "The gate sent an unreadable answer. Nothing was changed.",
  noAccess:
    "The Messages reader has no Full Disk Access on the Mac. Nothing was changed.",
  readerDown:
    "Can't reach the Messages reader on the Mac. Nothing was changed.",
  unknownConversation:
    "A conversation on the list is no longer on this Mac. Go back and review again.",
  mismatch:
    "The list the gate prepared does not match the list asked for. Nothing was signed.",
  cannotCheck:
    "The gate can't check the signature right now. Nothing was changed.",
} as const

const failure = (message: string, unreachable = false): MessagesFailure => ({
  ok: false,
  unreachable,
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
    return { ok: false, outcome: failure(MESSAGES_FAILURES.unreachable, true) }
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
        ? failure(MESSAGES_FAILURES.unreachable, true)
        : failure(MESSAGES_FAILURES.unreadable),
    }
  }
  try {
    return { ok: true, json: await response.json() }
  } catch {
    return { ok: false, outcome: failure(MESSAGES_FAILURES.unreadable) }
  }
}

/**
 * Recomputes on this device what the gate should have prepared for `request` and returns the
 * challenge to sign, or undefined when the card binds anything else: the list must be the
 * requested one in order, the payload hash must be the RFC 8785 hash of that list, and the
 * challenge the control-ceremony hash over those values.
 */
export async function checkedAllowlist(
  request: GateMessagesAllowlist,
  prepared: GateMessagesAllowlistPrepared
): Promise<PreparedAllowlist | undefined> {
  const returned = prepared.allowlist.conversations
  if (
    returned.length !== request.conversations.length ||
    returned.some((guid, index) => guid !== request.conversations[index])
  )
    return undefined
  const payloadHash = await sha256(canonicalize(prepared.allowlist))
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

/** Asks the gate to prepare the signed ceremony over the whole replacement list, and checks it. */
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
        ? failure(MESSAGES_FAILURES.readerDown, true)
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
