import type { DatabaseSync } from "node:sqlite"
import {
  validateGateMessagesAllowlistCompletion,
  validateGateMessagesAllowlistRequest,
  validateGateMessagesPresentRequest,
  validateGateMessagesSyncRequest,
} from "@eido/schemas"
import type {
  GateMessagesAllowlist,
  GateMessagesAllowlistPrepared,
  GateMessagesConversations,
  GateMessagesPresent,
  GateMessagesSyncPage,
  GateReadOutcome,
  MessagesMessage,
  MessagesSyncCursor,
} from "@eido/schemas"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import {
  beginConnectorRead,
  disableConnectorAfterAuthFailure,
  markConnectorSessionUnavailable,
  recordConnectorReadFailure,
  recordConnectorReadSuccess,
  releaseConnectorProbe,
} from "../connector-health"
import type { ConnectorProbe } from "../connector-connect"
import { controlRefusal } from "../control-approvals"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { OwnerTableInvalid } from "../owner-table"
import { invalid, jsonBody } from "../phone/shared"
import type { WebAuthnConfig } from "../webauthn"
import {
  approvedMessagesAllowlist,
  prepareMessagesAllowlist,
  setMessagesAllowlist,
} from "./allowlist"
import { MessagesReaderError } from "./reader-client"
import type { MessagesReader } from "./reader-client"

// The gate's Messages routes (ADR 0017). The data plane serves core two reads, both limited to
// the owner-signed allowlist: core never names a conversation, and nothing outside the list is
// asked of the reader or returned. The phone listener serves the owner the conversation list and
// the signed allowlist ceremony. Every read is audited with counts only: no guid, handle or text.

export const MESSAGES_CONNECTOR = "messages"

export type MessagesRouteState = {
  db: DatabaseSync
  webAuthn?: WebAuthnConfig
  /** Absent off macOS or with the reader's env unset; every route then answers 503. */
  messages?: MessagesReader
}

/** The cursor of an empty allowlist's first answer: before the first row and the first change. */
const START_CURSOR: MessagesSyncCursor = { rowid: 0, changedAt: "0" }

/** Present guids per reader request: 2000 at the longest guid and 200 chats stay under 1 MiB. */
const PRESENT_CHUNK = 2000

type Action = "sync" | "present" | "conversations"

function audit(
  db: DatabaseSync,
  action: Action,
  outcome: GateReadOutcome | undefined,
  counts: Readonly<Record<string, number>>
): void {
  append(db, {
    actor: "data-plane",
    action:
      outcome === undefined
        ? `messages.read.${action}`
        : `messages.read.${action}.${outcome}`,
    target: MESSAGES_CONNECTOR,
    detailHash: payloadHash(counts),
  })
}

const notConfigured = (): Reply =>
  apiError(503, "unavailable", "the Messages reader is not configured")

const unverified = (): Reply =>
  apiError(503, "unavailable", "the Messages allowlist cannot be verified")

/** The approved list, or undefined when it does not verify (tampered, unanchored, stale). */
function allowlist(db: DatabaseSync): GateMessagesAllowlist | undefined {
  try {
    return approvedMessagesAllowlist(db)
  } catch {
    return undefined
  }
}

/** The reply and the reader code for a failed reader call. */
function failure(error: unknown): { reply: Reply; code: string } {
  const code = error instanceof MessagesReaderError ? error.code : "unavailable"
  if (code === "no_full_disk_access")
    return {
      code,
      reply: apiError(
        502,
        "auth_failed",
        "the Messages reader has no Full Disk Access"
      ),
    }
  if (code === "session_unavailable")
    return {
      code,
      reply: apiError(
        502,
        "session_unavailable",
        "the Messages reader is not running"
      ),
    }
  return {
    code,
    reply: apiError(502, "unavailable", "the Messages reader is unavailable"),
  }
}

/**
 * Runs one reader read under the connector's breaker. A missing Full Disk Access grant disables
 * the connector (the owner must grant it again), a reader that is not running marks the session
 * unavailable without counting a failure, and anything else, a `schema_mismatch` included, is a
 * breaker failure.
 */
async function guardedRead(
  db: DatabaseSync,
  action: Action,
  read: () => Promise<Reply>
): Promise<Reply> {
  // These POSTs only read; the breaker's half-open probe is admitted for reads alone.
  const attempt = beginConnectorRead(db, MESSAGES_CONNECTOR, Date.now(), "GET")
  if (!attempt.allowed) {
    const reason = attempt.reason ?? "connector_open"
    audit(db, action, `refused.${reason}`, {})
    return apiError(
      503,
      "unavailable",
      reason === "connector_disabled"
        ? "connector is disabled"
        : "connector is waiting for its next read probe"
    )
  }
  try {
    const reply = await read()
    recordConnectorReadSuccess(db, MESSAGES_CONNECTOR, attempt)
    return reply
  } catch (error) {
    const { reply, code } = failure(error)
    audit(db, action, `failed.${code}`, {})
    if (code === "no_full_disk_access")
      disableConnectorAfterAuthFailure(db, MESSAGES_CONNECTOR)
    else if (code === "session_unavailable")
      markConnectorSessionUnavailable(db, MESSAGES_CONNECTOR)
    else
      recordConnectorReadFailure(db, MESSAGES_CONNECTOR, "unavailable", attempt)
    return reply
  } finally {
    releaseConnectorProbe(db, MESSAGES_CONNECTOR, attempt)
  }
}

/** One message per guid, in page order, keeping the last copy (the reader's latest state). */
function deduped(
  messages: readonly MessagesMessage[],
  chats: ReadonlySet<string>
): MessagesMessage[] {
  const byGuid = new Map<string, MessagesMessage>()
  for (const message of messages) {
    if (!chats.has(message.chat)) continue
    byGuid.delete(message.guid)
    byGuid.set(message.guid, message)
  }
  return [...byGuid.values()]
}

/**
 * `POST /messages/sync`: one page of the approved conversations' messages since the cursor. An
 * empty allowlist answers at once, without asking the reader: no messages, the same cursor (or
 * the start cursor when core sent none) and `more: false`. A message whose chat is not on the
 * list is dropped even if the reader returned it.
 */
async function syncRoute(
  request: GateRequest,
  state: MessagesRouteState
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const parsed = validateGateMessagesSyncRequest(body.value)
  if (!parsed.ok) return invalid("a Messages sync request", parsed.errors)
  const reader = state.messages
  if (reader === undefined) return notConfigured()
  const list = allowlist(state.db)
  if (list === undefined) {
    audit(state.db, "sync", "refused.unverified", {})
    return unverified()
  }
  const { cursor, limit } = parsed.value
  if (list.conversations.length === 0) {
    audit(state.db, "sync", undefined, { conversations: 0, messages: 0 })
    const page: GateMessagesSyncPage = {
      conversations: [],
      messages: [],
      nextCursor: cursor ?? START_CURSOR,
      more: false,
    }
    return { status: 200, body: page }
  }
  return guardedRead(state.db, "sync", async () => {
    const read = await reader.sync(list.conversations, cursor, limit)
    const messages = deduped(read.messages, new Set(list.conversations))
    audit(state.db, "sync", undefined, {
      conversations: list.conversations.length,
      messages: messages.length,
      dropped: read.messages.length - messages.length,
    })
    const page: GateMessagesSyncPage = {
      conversations: list.conversations,
      messages,
      nextCursor: read.nextCursor,
      more: read.more,
    }
    return { status: 200, body: page }
  })
}

/**
 * `POST /messages/present`: which of core's guids are still linked to an approved conversation.
 * An empty allowlist answers none at once. The reply holds only guids core asked about.
 */
async function presentRoute(
  request: GateRequest,
  state: MessagesRouteState
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const parsed = validateGateMessagesPresentRequest(body.value)
  if (!parsed.ok) return invalid("a Messages present request", parsed.errors)
  const reader = state.messages
  if (reader === undefined) return notConfigured()
  const list = allowlist(state.db)
  if (list === undefined) {
    audit(state.db, "present", "refused.unverified", {})
    return unverified()
  }
  const asked = [...new Set(parsed.value.guids)]
  if (list.conversations.length === 0) {
    audit(state.db, "present", undefined, {
      requested: asked.length,
      present: 0,
    })
    const none: GateMessagesPresent = { present: [] }
    return { status: 200, body: none }
  }
  return guardedRead(state.db, "present", async () => {
    const found = new Set<string>()
    for (let start = 0; start < asked.length; start += PRESENT_CHUNK) {
      const chunk = asked.slice(start, start + PRESENT_CHUNK)
      for (const guid of await reader.present(list.conversations, chunk))
        found.add(guid)
    }
    const present = asked.filter((guid) => found.has(guid))
    audit(state.db, "present", undefined, {
      requested: asked.length,
      present: present.length,
    })
    const reply: GateMessagesPresent = { present }
    return { status: 200, body: reply }
  })
}

/** The data-plane Messages routes; undefined for any other request. */
export async function messagesRoute(
  request: GateRequest,
  state: MessagesRouteState
): Promise<Reply | undefined> {
  if (request.method !== "POST") return undefined
  if (request.path === "/messages/sync") return syncRoute(request, state)
  if (request.path === "/messages/present") return presentRoute(request, state)
  return undefined
}

/**
 * `GET /messages/conversations` (phone, session): every conversation's metadata from the reader,
 * each marked approved when it is on the signed list. A list that does not verify is 503, so
 * the page never shows a forged approval.
 */
export async function getMessagesConversations(
  state: MessagesRouteState
): Promise<Reply> {
  const reader = state.messages
  if (reader === undefined) return notConfigured()
  const list = allowlist(state.db)
  if (list === undefined) {
    audit(state.db, "conversations", "refused.unverified", {})
    return unverified()
  }
  try {
    const conversations = await reader.conversations()
    const approved = new Set(list.conversations)
    const body: GateMessagesConversations = {
      conversations: conversations.map((conversation) => ({
        conversation,
        approved: approved.has(conversation.guid),
      })),
    }
    audit(state.db, "conversations", undefined, {
      conversations: conversations.length,
      approved: body.conversations.filter((c) => c.approved).length,
    })
    return { status: 200, body }
  } catch (error) {
    const { reply, code } = failure(error)
    audit(state.db, "conversations", `failed.${code}`, {})
    return reply
  }
}

/**
 * `POST /messages/conversations/prepare` (phone, session): the signed ceremony over the whole
 * replacement list. Every guid must be a conversation the reader reports now.
 */
export async function prepareMessagesConversationsRoute(
  request: GateRequest,
  state: MessagesRouteState
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const parsed = validateGateMessagesAllowlistRequest(body.value)
  if (!parsed.ok) return invalid("a Messages allowlist request", parsed.errors)
  const reader = state.messages
  if (reader === undefined) return notConfigured()
  let known: Set<string>
  try {
    known = new Set((await reader.conversations()).map((c) => c.guid))
  } catch (error) {
    return failure(error).reply
  }
  try {
    const prepared = prepareMessagesAllowlist(
      state.db,
      parsed.value.allowlist,
      known
    )
    const reply: GateMessagesAllowlistPrepared = {
      id: prepared.id,
      purpose: "policy.set",
      target: "messages-conversations",
      payloadHash: prepared.payloadHash,
      nonce: prepared.nonce,
      challenge: prepared.challenge,
      allowlist: prepared.value,
    }
    return { status: 200, body: reply }
  } catch (error) {
    if (error instanceof OwnerTableInvalid)
      return apiError(400, "invalid_request", error.message)
    return apiError(
      503,
      "unavailable",
      "the Messages allowlist could not be prepared"
    )
  }
}

/**
 * `POST /messages/conversations/complete` (phone, signed): stores the list only inside a
 * verified, single-use `policy.set` passkey assertion over exactly this list. A refusal stores
 * nothing and leaves the stored list as it was.
 */
export async function completeMessagesConversationsRoute(
  request: GateRequest,
  state: MessagesRouteState
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const completion = validateGateMessagesAllowlistCompletion(body.value)
  if (!completion.ok)
    return invalid("a Messages allowlist completion", completion.errors)
  if (state.webAuthn === undefined)
    return apiError(503, "unavailable", "WebAuthn is unavailable")
  try {
    setMessagesAllowlist(state.db, completion.value.allowlist, {
      config: state.webAuthn,
      request: completion.value.authorization,
    })
    return { status: 200, body: { saved: true } }
  } catch (error) {
    if (error instanceof OwnerTableInvalid)
      return apiError(400, "invalid_request", error.message)
    return controlRefusal(
      error,
      apiError(
        409,
        "already_decided",
        "the Messages allowlist approval was refused"
      )
    )
  }
}

/** The connector check after the owner connects Messages: the reader's status op. */
export function messagesProbe(
  reader: Pick<MessagesReader, "status">
): ConnectorProbe {
  return async () => {
    try {
      return (await reader.status()).fullDiskAccess ? "ok" : "auth_failed"
    } catch (error) {
      if (!(error instanceof MessagesReaderError)) return "unavailable"
      if (error.code === "no_full_disk_access") return "auth_failed"
      // Nothing answered on the socket: the breaker is left as it was (connector-connect.ts).
      return error.code === "session_unavailable"
        ? "session_unavailable"
        : "unavailable"
    }
  }
}
