import type {
  MessagesConversation,
  MessagesMessage,
  MessagesReaderStatus,
  MessagesReaderSyncPage,
  MessagesSyncCursor,
} from "@eido/schemas"
import type {
  MessagesContacts,
  MessagesNames,
  MessagesReader,
} from "./reader-client"

// An in-memory Messages reader for the gate's route tests (ADR 0017). It records every call, so a
// test can prove what the gate asked the reader for. All data is synthetic: invented names,
// handles at example.invalid and numbers in the fictional +1 555 01xx range. Tests only.

export const BUILD_SHA256 = "c".repeat(64)

export const CHAT_A = "iMessage;-;ada@example.invalid"
export const CHAT_B = "SMS;-;+15555550123"
export const CHAT_C = "iMessage;+;chat000000000000000001"

export const CONVERSATIONS: MessagesConversation[] = [
  {
    guid: CHAT_A,
    service: "iMessage",
    style: "direct",
    displayName: null,
    participants: ["ada@example.invalid"],
    lastMessageAt: "2026-11-30T09:00:00.000Z",
  },
  {
    guid: CHAT_B,
    service: "SMS",
    style: "direct",
    displayName: null,
    participants: ["+15555550123"],
    lastMessageAt: "2026-11-29T18:30:00.000Z",
  },
  {
    guid: CHAT_C,
    service: "iMessage",
    style: "group",
    displayName: "Invented book club",
    participants: ["ada@example.invalid", "+15555550142"],
    lastMessageAt: null,
  },
]

/** One text message; the text is a marker a test can search the audit log for. */
export function textMessage(
  rowid: number,
  chat: string,
  text: string,
  guid = `msg-${String(rowid)}`
): MessagesMessage {
  return {
    rowid,
    guid,
    chat,
    service: "iMessage",
    sender: "ada@example.invalid",
    fromMe: false,
    sentAt: "2026-11-30T09:00:00.000Z",
    content: { kind: "text", text },
    attachments: [],
  }
}

export type ReaderCall =
  | { op: "status" }
  | { op: "conversations" }
  | {
      op: "sync"
      chats: string[]
      cursor: MessagesSyncCursor | null
      limit: number
    }
  | { op: "present"; chats: string[]; guids: string[] }
  | { op: "tail"; chat: string; limit: number }
  | { op: "names"; handles: string[] }
  | { op: "ask_contacts" }

export type FakeReaderAnswers = {
  status?: () => MessagesReaderStatus
  conversations?: () => MessagesConversation[]
  sync?: (chats: readonly string[]) => MessagesReaderSyncPage
  present?: (chats: readonly string[], guids: readonly string[]) => string[]
  tail?: (chat: string, limit: number) => MessagesMessage[]
  names?: (handles: readonly string[]) => MessagesNames
  askContacts?: () => MessagesContacts | "outdated"
}

/** `CONVERSATIONS` as a reader that knows `writtenTo` reports them, the listed ones written to. */
export const writtenTo = (...guids: string[]): MessagesConversation[] =>
  CONVERSATIONS.map((entry) => ({
    ...entry,
    writtenTo: guids.includes(entry.guid),
  }))

/**
 * A reader that answers from `answers` (each defaulting to a plausible reply) and records every
 * call. An answer that throws makes the call reject with that error, as the client would.
 */
export function fakeMessagesReader(
  answers: FakeReaderAnswers = {}
): MessagesReader & { calls: ReaderCall[] } {
  const calls: ReaderCall[] = []
  const run = <T>(work: () => T): Promise<T> => {
    try {
      return Promise.resolve(work())
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error))
      )
    }
  }
  return {
    calls,
    status: () => {
      calls.push({ op: "status" })
      return run(
        answers.status ??
          (() => ({
            buildSha256: BUILD_SHA256,
            fullDiskAccess: true,
            contacts: "granted" as const,
          }))
      )
    },
    conversations: () => {
      calls.push({ op: "conversations" })
      return run(answers.conversations ?? (() => CONVERSATIONS))
    },
    sync: (chats, cursor, limit) => {
      calls.push({ op: "sync", chats: [...chats], cursor, limit })
      return run(() =>
        answers.sync === undefined
          ? {
              messages: [],
              nextCursor: { rowid: 0, changedAt: "0" },
              more: false,
            }
          : answers.sync(chats)
      )
    },
    present: (chats, guids) => {
      calls.push({ op: "present", chats: [...chats], guids: [...guids] })
      return run(() =>
        answers.present === undefined ? [] : answers.present(chats, guids)
      )
    },
    tail: (chat, limit) => {
      calls.push({ op: "tail", chat, limit })
      return run(() =>
        answers.tail === undefined ? [] : answers.tail(chat, limit)
      )
    },
    names: (handles) => {
      calls.push({ op: "names", handles: [...handles] })
      return run<MessagesNames>(() =>
        answers.names === undefined
          ? { contacts: "granted", names: new Map() }
          : answers.names(handles)
      )
    },
    askContacts: () => {
      calls.push({ op: "ask_contacts" })
      return run(answers.askContacts ?? (() => "granted" as const))
    },
  }
}
