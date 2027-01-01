import { lstatSync } from "node:fs"
import {
  validateMessagesReaderContacts,
  validateMessagesReaderConversations,
  validateMessagesReaderNames,
  validateMessagesReaderPresent,
  validateMessagesReaderRequest,
  validateMessagesReaderResponse,
  validateMessagesReaderStatus,
  validateMessagesReaderTail,
  validateMessagesReaderSyncPage,
} from "@eido/schemas"
import type {
  MessagesConversation,
  MessagesMessage,
  MessagesReaderContacts,
  MessagesReaderRequest,
  MessagesReaderResponse,
  MessagesReaderStatus,
  MessagesReaderSyncPage,
  MessagesSyncCursor,
  ValidationResult,
} from "@eido/schemas"
import {
  assertSocketPath,
  exchange,
  parseFrameBody,
  sentNothing,
  socketRefusal,
} from "../session-bridge/client"
import type { Lstat } from "../trusted-ancestors"
import { MESSAGES_READER_SOCKET_ENV } from "./config"
import { nameByHandle } from "./names"

// The gate's client for the Messages reader (ADR 0017, decisions 3 and 5). One request and one
// reply per connection, framed as the session bridge is (a 4-byte big-endian length, then UTF-8
// JSON). Node cannot read a Unix socket's peer credentials, so the reader is authenticated by
// the file system: before every connect the socket must belong to the owner's uid and sit in
// directories only that uid or root can change. Every reply is parsed with the envelope schema,
// then with the operation's own schema; nothing is cast.

/** The reader refuses a longer request with `frame_too_large`; the client never sends one. */
export const READER_MAX_REQUEST_BYTES = 1024 * 1024
/** The reader never sends a longer reply; a header naming one is refused unread. */
export const READER_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
/** The whole exchange, connect to close: a 500-message page from a large chat.db included. */
export const READER_TIMEOUT_MS = 30_000
/** Names only decorate a list or a card, so nothing waits for them as long as for messages. */
export const NAMES_TIMEOUT_MS = 10_000
/** The owner has this long to answer the Contacts prompt before the gate stops listening. */
export const ASK_CONTACTS_TIMEOUT_MS = 120_000
/** Handles per names request, the schema's limit, and the bytes they may take of the frame. */
const NAMES_CHUNK = 2000
const NAMES_CHUNK_BYTES = READER_MAX_REQUEST_BYTES - 1024
/** The most handles one lookup asks about; the newest conversations come first. */
export const NAMES_MAX_HANDLES = 10_000

/**
 * Why a reader call failed. The reader's own codes come through unchanged. `session_unavailable`:
 * nothing was sent (the socket is absent, not the owner's, or did not accept in time).
 * `bad_reply`: the reply is not JSON or is outside the schema. `unavailable`: the connection
 * failed, the deadline passed after the request was sent, or the reply frame was refused.
 */
export type MessagesReaderFailure =
  | Extract<MessagesReaderResponse, { ok: false }>["code"]
  | "session_unavailable"
  | "bad_reply"

export class MessagesReaderError extends Error {
  readonly code: MessagesReaderFailure
  constructor(code: MessagesReaderFailure, message: string) {
    super(message)
    this.name = "MessagesReaderError"
    this.code = code
  }
}

/** The reader's Contacts permission. */
export type MessagesContacts = MessagesReaderContacts["contacts"]

/**
 * The Contacts names of the asked handles. `outdated`: the reader answers, and is older than the
 * request. That is no failure of the connector, which keeps working without names.
 */
export type MessagesNames =
  | { contacts: MessagesContacts; names: ReadonlyMap<string, string> }
  | "outdated"

export type MessagesReader = {
  /** The reader's build hash and whether chat.db opens read-only. */
  status: () => Promise<MessagesReaderStatus>
  /** Every conversation's metadata; no message text. */
  conversations: () => Promise<MessagesConversation[]>
  /** One page of the listed chats' messages since `cursor`. */
  sync: (
    chats: readonly string[],
    cursor: MessagesSyncCursor | null,
    limit: number
  ) => Promise<MessagesReaderSyncPage>
  /** The listed message guids still linked to one of the listed chats. */
  present: (
    chats: readonly string[],
    guids: readonly string[]
  ) => Promise<string[]>
  /** The newest `limit` messages of one chat, newest first, with each outgoing one's delivery. */
  tail: (chat: string, limit: number) => Promise<MessagesMessage[]>
  /** The Contacts name of each handle that has exactly one; at most `NAMES_MAX_HANDLES` are asked. */
  names: (handles: readonly string[]) => Promise<MessagesNames>
  /**
   * Has macOS ask the owner for the reader's Contacts access, when it was never asked, and gives
   * the permission after that. Calls while the prompt is up share it.
   */
  askContacts: () => Promise<MessagesContacts | "outdated">
}

const absent = (error: unknown): boolean =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ECONNREFUSED")

function checked<T>(result: ValidationResult<T>, what: string): T {
  if (!result.ok)
    throw new MessagesReaderError(
      "bad_reply",
      `the Messages reader's ${what} is outside the schema`
    )
  return result.value
}

/** `handles` in requests that stay under the schema's count and the reader's frame limit. */
function handleChunks(handles: readonly string[]): string[][] {
  const chunks: string[][] = []
  let bytes = 0
  for (const handle of handles) {
    const size = Buffer.byteLength(JSON.stringify(handle), "utf8") + 1
    const last = chunks.at(-1)
    if (
      last === undefined ||
      last.length >= NAMES_CHUNK ||
      bytes + size > NAMES_CHUNK_BYTES
    ) {
      chunks.push([handle])
      bytes = size
    } else {
      last.push(handle)
      bytes += size
    }
  }
  return chunks
}

/**
 * The client for the reader at `socketPath`, run by `ownerUid`. A socket that is absent or not
 * the owner's is `session_unavailable`, and no byte is sent to it.
 */
export function createMessagesReader(
  socketPath: string,
  ownerUid: number,
  lstat: Lstat = lstatSync,
  timeoutMs: number = READER_TIMEOUT_MS
): MessagesReader {
  assertSocketPath(socketPath, MESSAGES_READER_SOCKET_ENV)

  async function call(
    request: MessagesReaderRequest,
    limitMs = timeoutMs
  ): Promise<unknown> {
    // The gate builds every request; one outside the reader's schema is never sent.
    if (!validateMessagesReaderRequest(request).ok)
      throw new MessagesReaderError(
        "invalid_request",
        "the Messages reader request is outside the schema"
      )
    const body = Buffer.from(JSON.stringify(request), "utf8")
    if (body.length > READER_MAX_REQUEST_BYTES)
      throw new MessagesReaderError(
        "frame_too_large",
        "the Messages reader request is over 1 MiB"
      )
    const deadline = Date.now() + limitMs
    let refusal
    try {
      refusal = socketRefusal(socketPath, ownerUid, lstat)
    } catch (error) {
      throw new MessagesReaderError(
        absent(error) ? "session_unavailable" : "unavailable",
        absent(error)
          ? "the Messages reader is not running"
          : "the Messages reader socket is unreadable"
      )
    }
    if (refusal !== undefined)
      throw new MessagesReaderError(
        refusal === "untrusted" ? "session_unavailable" : "unavailable",
        refusal === "untrusted"
          ? "the Messages reader socket is not the owner's"
          : "the Messages reader path is not a socket"
      )
    const header = Buffer.alloc(4)
    header.writeUInt32BE(body.length, 0)
    let reply: Buffer
    try {
      reply = await exchange(socketPath, Buffer.concat([header, body]), {
        timeoutMs: Math.max(1, deadline - Date.now()),
        maxResponseBytes: READER_MAX_RESPONSE_BYTES,
      })
    } catch (error) {
      throw new MessagesReaderError(
        sentNothing(error) ? "session_unavailable" : "unavailable",
        "the Messages reader did not answer"
      )
    }
    let parsed: unknown
    try {
      parsed = parseFrameBody(reply)
    } catch {
      throw new MessagesReaderError(
        "bad_reply",
        "the Messages reader's reply is not JSON"
      )
    }
    const envelope = checked(validateMessagesReaderResponse(parsed), "reply")
    if (!envelope.ok)
      throw new MessagesReaderError(
        envelope.code,
        `the Messages reader refused: ${envelope.code}`
      )
    return envelope.result
  }

  /**
   * A call an older reader does not know. `call` sends only requests inside the schema, so an
   * `invalid_request` here is the reader saying that it does not know the operation.
   */
  async function newerCall(
    request: MessagesReaderRequest,
    limitMs: number
  ): Promise<{ result: unknown } | "outdated"> {
    try {
      return { result: await call(request, limitMs) }
    } catch (error) {
      if (
        error instanceof MessagesReaderError &&
        error.code === "invalid_request"
      )
        return "outdated"
      throw error
    }
  }

  const status = async (limitMs = timeoutMs) =>
    checked(
      validateMessagesReaderStatus(await call({ op: "status" }, limitMs)),
      "status"
    )

  async function names(handles: readonly string[]): Promise<MessagesNames> {
    const asked = [...new Set(handles)].slice(0, NAMES_MAX_HANDLES)
    if (asked.length === 0) {
      const { contacts } = await status(Math.min(timeoutMs, NAMES_TIMEOUT_MS))
      return contacts === undefined
        ? "outdated"
        : { contacts, names: new Map() }
    }
    const deadline = Date.now() + Math.min(timeoutMs, NAMES_TIMEOUT_MS)
    const answered: { handle: string; name: string }[] = []
    let contacts: MessagesContacts = "not_asked"
    for (const chunk of handleChunks(asked)) {
      const reply = await newerCall(
        { op: "names", handles: chunk },
        Math.max(1, deadline - Date.now())
      )
      if (reply === "outdated") return reply
      const page = checked(validateMessagesReaderNames(reply.result), "names")
      contacts = page.contacts
      if (contacts !== "granted") return { contacts, names: new Map() }
      answered.push(...page.names)
    }
    return { contacts, names: nameByHandle(asked, answered) }
  }

  let asking: Promise<MessagesContacts | "outdated"> | undefined
  async function ask(): Promise<MessagesContacts | "outdated"> {
    const reply = await newerCall(
      { op: "ask_contacts" },
      ASK_CONTACTS_TIMEOUT_MS
    )
    return reply === "outdated"
      ? reply
      : checked(validateMessagesReaderContacts(reply.result), "permission")
          .contacts
  }

  return {
    status: () => status(),
    names,
    askContacts: () => {
      asking ??= ask().finally(() => {
        asking = undefined
      })
      return asking
    },
    conversations: async () =>
      checked(
        validateMessagesReaderConversations(
          await call({ op: "conversations" })
        ),
        "conversation list"
      ).conversations,
    sync: async (chats, cursor, limit) =>
      checked(
        validateMessagesReaderSyncPage(
          await call({ op: "sync", chats: [...chats], cursor, limit })
        ),
        "sync page"
      ),
    present: async (chats, guids) =>
      checked(
        validateMessagesReaderPresent(
          await call({ op: "present", chats: [...chats], guids: [...guids] })
        ),
        "present list"
      ).present,
    tail: async (chat, limit) =>
      checked(
        validateMessagesReaderTail(await call({ op: "tail", chat, limit })),
        "tail"
      ).messages,
  }
}
