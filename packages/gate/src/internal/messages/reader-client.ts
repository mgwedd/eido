import { lstatSync } from "node:fs"
import {
  validateMessagesReaderConversations,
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

  async function call(request: MessagesReaderRequest): Promise<unknown> {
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
    const deadline = Date.now() + timeoutMs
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

  return {
    status: async () =>
      checked(
        validateMessagesReaderStatus(await call({ op: "status" })),
        "status"
      ),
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
