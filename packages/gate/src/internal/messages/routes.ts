import type { DatabaseSync } from "node:sqlite"
import {
  messagesScope,
  validateGateMessagesAllowlistCompletion,
  validateGateMessagesAllowlistRequest,
  validateGateMessagesPresentRequest,
  validateGateMessagesSyncRequest,
} from "@eido/schemas"
import type {
  GateMessagesAllowlist,
  GateMessagesAllowlistPrepared,
  GateMessagesConversations,
  GateMessagesPeople,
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
import { prepareMessagesAllowlist, setMessagesAllowlist } from "./allowlist"
import { MESSAGES_CONNECTOR } from "./destinations"
import { MessagesReaderError } from "./reader-client"
import type { MessagesReader } from "./reader-client"
import {
  listForRead,
  listNow,
  needsList,
  scopeForRead,
  signedChoice,
} from "./scope"
import type { SendingCheck } from "./sending-check"

// The gate's Messages routes (ADR 0017). The data plane serves core three reads, all limited to
// what the owner's signed choice opens (scope.ts): core may narrow a read to some of those
// conversations and never widen it, and nothing outside them is asked of the reader or returned.
// The phone listener serves the owner the conversation list and the signed ceremony over the
// choice; its setup routes are in setup.ts. Every read is audited with counts only: no guid,
// handle, name or text.

export type MessagesRouteState = {
  db: DatabaseSync
  webAuthn?: WebAuthnConfig
  /** Absent off macOS or with the reader's env unset: every route but setup then answers 503. */
  messages?: MessagesReader
  /** Absent where the gate does not run the Messages scripts itself. */
  messagesSendingCheck?: SendingCheck
}

/** The cursor of an empty allowlist's first answer: before the first row and the first change. */
const START_CURSOR: MessagesSyncCursor = { rowid: 0, changedAt: "0" }

/** Present guids per reader request: 2000 at the longest guid and 1000 chats stay under 1 MiB. */
const PRESENT_CHUNK = 2000

type Action = "sync" | "present" | "people" | "conversations"

export function auditMessagesRead(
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

const choiceChanged = (): Reply =>
  apiError(
    503,
    "unavailable",
    "the choice of conversations changed during the read; try again"
  )

/** What a read that worked answers, and the counts its audit row holds. */
type Answer = {
  body: GateMessagesSyncPage | GateMessagesPresent | GateMessagesPeople
  counts: Readonly<Record<string, number>>
}

function answered(
  db: DatabaseSync,
  action: Action,
  { body, counts }: Answer
): Reply {
  auditMessagesRead(db, action, undefined, counts)
  return { status: 200, body }
}

/**
 * `answer`, if the owner's choice is still the one it was read by. They can close a conversation
 * while the reader answers, and what the old choice opened must not leave after that. The answer is
 * refused whole and not filtered: the reader was not asked about what the new choice may open, and a
 * page would move core's cursor past it. Core reads again on its next run.
 */
function answerIfUnchanged(
  db: DatabaseSync,
  action: Action,
  choice: GateMessagesAllowlist,
  answer: Answer
): Reply {
  const now = signedChoice(db)
  if (now === undefined) {
    auditMessagesRead(db, action, "refused.unverified", {})
    return unverified()
  }
  if (payloadHash(now) !== payloadHash(choice)) {
    auditMessagesRead(db, action, "refused.choice_changed", {})
    return choiceChanged()
  }
  return answered(db, action, answer)
}

/** The reply and the reader code for a failed reader call. */
export function readerFailure(error: unknown): { reply: Reply; code: string } {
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
 * Runs one reader read under the connector's breaker, and answers it only while `choice` is still
 * the owner's. A missing Full Disk Access grant disables the connector (the owner must grant it
 * again), a reader that is not running marks the session unavailable without counting a failure, and
 * anything else, a `schema_mismatch` included, is a breaker failure.
 */
async function guardedRead(
  db: DatabaseSync,
  action: Action,
  choice: GateMessagesAllowlist,
  read: () => Promise<Answer>
): Promise<Reply> {
  // These POSTs only read; the breaker's half-open probe is admitted for reads alone.
  const attempt = beginConnectorRead(db, MESSAGES_CONNECTOR, Date.now(), "GET")
  if (!attempt.allowed) {
    const reason = attempt.reason ?? "connector_open"
    auditMessagesRead(db, action, `refused.${reason}`, {})
    return apiError(
      503,
      "unavailable",
      reason === "connector_disabled"
        ? "connector is disabled"
        : "connector is waiting for its next read probe"
    )
  }
  try {
    const answer = await read()
    recordConnectorReadSuccess(db, MESSAGES_CONNECTOR, attempt)
    return answerIfUnchanged(db, action, choice, answer)
  } catch (error) {
    const { reply, code } = readerFailure(error)
    auditMessagesRead(db, action, `failed.${code}`, {})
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

/** A POST that takes no input; anything but an empty object is refused. */
export async function emptyBodyRefusal(
  request: GateRequest
): Promise<Reply | undefined> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  return typeof body.value === "object" &&
    body.value !== null &&
    !Array.isArray(body.value) &&
    Object.keys(body.value).length === 0
    ? undefined
    : apiError(400, "invalid_request", "the body is not an empty object")
}

/** Whether nothing can be open under `choice`, so that the reader need not be asked. */
const opensNothing = (choice: GateMessagesAllowlist): boolean =>
  choice.conversations.length === 0 && !needsList(choice)

/**
 * `POST /messages/sync`: one page of the open conversations' messages since the cursor, of all of
 * them or of the ones `only` names. A guid in `only` that is not open is ignored. With nothing to
 * read, the reader is not asked for messages: none, the same cursor (or the start cursor when core
 * sent none) and `more: false`. A message whose chat was not asked for is dropped even if the
 * reader returned it. `conversations` is always the whole scope, because core drops what is not in
 * it, and `choice` names the choice it is the scope of.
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
  const choice = signedChoice(state.db)
  if (choice === undefined) {
    auditMessagesRead(state.db, "sync", "refused.unverified", {})
    return unverified()
  }
  const { cursor, limit, only } = parsed.value
  const under = payloadHash(choice)
  const nothing = (conversations: string[]): Answer => ({
    body: {
      choice: under,
      conversations,
      messages: [],
      nextCursor: cursor ?? START_CURSOR,
      more: false,
    },
    counts: { conversations: 0, messages: 0 },
  })
  if (opensNothing(choice)) return answered(state.db, "sync", nothing([]))
  return guardedRead(state.db, "sync", choice, async () => {
    const scope = [...(await scopeForRead(reader, choice)).keys()]
    const wanted = only === undefined ? undefined : new Set(only)
    const chats =
      wanted === undefined ? scope : scope.filter((guid) => wanted.has(guid))
    if (chats.length === 0) return nothing(scope)
    const read = await reader.sync(chats, cursor, limit)
    const messages = deduped(read.messages, new Set(chats))
    return {
      body: {
        choice: under,
        conversations: scope,
        messages,
        nextCursor: read.nextCursor,
        more: read.more,
      },
      counts: {
        conversations: chats.length,
        messages: messages.length,
        dropped: read.messages.length - messages.length,
      },
    }
  })
}

/**
 * `POST /messages/present`: which of core's guids are still linked to an open conversation. With
 * nothing open it answers none at once. The reply holds only guids core asked about.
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
  const choice = signedChoice(state.db)
  if (choice === undefined) {
    auditMessagesRead(state.db, "present", "refused.unverified", {})
    return unverified()
  }
  const asked = [...new Set(parsed.value.guids)]
  const answer = (found: ReadonlySet<string>): Answer => {
    const present = asked.filter((guid) => found.has(guid))
    return {
      body: { present },
      counts: { requested: asked.length, present: present.length },
    }
  }
  if (opensNothing(choice))
    return answered(state.db, "present", answer(new Set()))
  return guardedRead(state.db, "present", choice, async () => {
    const chats = [...(await scopeForRead(reader, choice)).keys()]
    const found = new Set<string>()
    if (chats.length === 0) return answer(found)
    for (let start = 0; start < asked.length; start += PRESENT_CHUNK) {
      const chunk = asked.slice(start, start + PRESENT_CHUNK)
      for (const guid of await reader.present(chats, chunk)) found.add(guid)
    }
    return answer(found)
  })
}

type Named = {
  contacts: GateMessagesConversations["contacts"]
  names: ReadonlyMap<string, string>
}

/**
 * The Contacts names of `handles`. Names only decorate, so a reader that is too old, has no
 * Contacts access or does not answer gives none, and is no failure of the read they belong to.
 */
async function namesOf(
  reader: MessagesReader,
  handles: readonly string[]
): Promise<Named> {
  try {
    const answer = await reader.names(handles)
    if (answer !== "outdated") return answer
  } catch {
    // As for an outdated reader below.
  }
  return { contacts: "unknown", names: new Map() }
}

/**
 * `POST /messages/people`: who is in each open conversation that the reader lists, with their
 * Contacts names. The body is an empty object: core never names a conversation or a handle here.
 * `names` says whether Contacts was read, so that core keeps the names it has when it was not. An
 * owner who turned Contacts off wants the names gone, so that counts as read.
 */
async function peopleRoute(
  request: GateRequest,
  state: MessagesRouteState
): Promise<Reply> {
  const refused = await emptyBodyRefusal(request)
  if (refused !== undefined) return refused
  const reader = state.messages
  if (reader === undefined) return notConfigured()
  const choice = signedChoice(state.db)
  if (choice === undefined) {
    auditMessagesRead(state.db, "people", "refused.unverified", {})
    return unverified()
  }
  if (opensNothing(choice))
    return answered(state.db, "people", {
      body: { people: [], names: "known" },
      counts: { conversations: 0, named: 0 },
    })
  return guardedRead(state.db, "people", choice, async () => {
    const listed = await listForRead(reader, choice)
    const scope = messagesScope(choice, listed)
    const open = listed.filter(({ guid }) => scope.has(guid))
    const handles = open.flatMap(({ participants }) => participants)
    const { contacts, names }: Named =
      handles.length === 0
        ? { contacts: "granted", names: new Map() }
        : await namesOf(reader, handles)
    const body: GateMessagesPeople = {
      names:
        contacts === "granted" || contacts === "denied" ? "known" : "unknown",
      people: open.map((conversation) => ({
        conversation: conversation.guid,
        group: conversation.style === "group",
        title: conversation.style === "group" ? conversation.displayName : null,
        service: conversation.service,
        participants: conversation.participants.map((handle) => ({
          handle,
          name: names.get(handle) ?? null,
        })),
      })),
    }
    return {
      body,
      counts: { conversations: open.length, named: names.size },
    }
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
  if (request.path === "/messages/people") return peopleRoute(request, state)
  return undefined
}

/**
 * `GET /messages/conversations` (phone, session): every conversation's metadata from the reader,
 * with its Contacts names and why it is open now, and the signed choice itself. A choice that does
 * not verify is 503, so the page never shows a forged one.
 */
export async function getMessagesConversations(
  state: MessagesRouteState
): Promise<Reply> {
  const reader = state.messages
  if (reader === undefined) return notConfigured()
  const choice = signedChoice(state.db)
  if (choice === undefined) {
    auditMessagesRead(state.db, "conversations", "refused.unverified", {})
    return unverified()
  }
  try {
    const conversations = await listNow(reader, choice)
    const scope = messagesScope(choice, conversations)
    const { contacts, names } = await namesOf(
      reader,
      conversations.flatMap(({ participants }) => participants)
    )
    const body: GateMessagesConversations = {
      conversations: conversations.map((conversation) => ({
        conversation,
        open: scope.get(conversation.guid) ?? null,
        names: [...new Set(conversation.participants)].flatMap((handle) => {
          const name = names.get(handle)
          return name === undefined ? [] : [{ handle, name }]
        }),
      })),
      allowlist: choice,
      contacts,
    }
    auditMessagesRead(state.db, "conversations", undefined, {
      conversations: conversations.length,
      open: scope.size,
    })
    return { status: 200, body }
  } catch (error) {
    const { reply, code } = readerFailure(error)
    auditMessagesRead(state.db, "conversations", `failed.${code}`, {})
    return reply
  }
}

/**
 * `POST /messages/conversations/prepare` (phone, session): the signed ceremony over the whole
 * replacement choice. Every guid must be a conversation the reader reports now, or be in the
 * stored one.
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
    return readerFailure(error).reply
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
