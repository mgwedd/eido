// Test support for text conversations: invented people at example.invalid and the fictional
// 555-01xx numbers, stored through the real sync.
import type { DatabaseSync } from "node:sqlite"
import type {
  GateMessagesPeople,
  GateMessagesSyncRequest,
  MessagesMessage,
} from "@eido/schemas"
import { storePeople } from "../../texts/people"
import { storedCursor, syncMessages } from "./sync"
import type { MessagesClient } from "./sync"

export const MIRA = "+15555550123"
export const TOBIN = "tobin@example.invalid"
export const MIRA_CHAT = `iMessage;-;${MIRA}`
export const TOBIN_CHAT = `iMessage;-;${TOBIN}`
export const GROUP_CHAT = "iMessage;+;chat5550100"

/** A text from Mira in her own conversation, unless `over` says otherwise. */
export function text(
  guid: string,
  sentAt: string,
  body: string | MessagesMessage["content"],
  over: Partial<MessagesMessage> = {}
): MessagesMessage {
  return {
    rowid: 1,
    guid,
    chat: MIRA_CHAT,
    service: "iMessage",
    sender: MIRA,
    fromMe: false,
    sentAt,
    content: typeof body === "string" ? { kind: "text", text: body } : body,
    attachments: [],
    ...over,
  }
}

/** The owner's own text, which names no sender. */
export function own(
  guid: string,
  sentAt: string,
  body: string | MessagesMessage["content"],
  over: Partial<MessagesMessage> = {}
): MessagesMessage {
  const message = { ...text(guid, sentAt, body, over), fromMe: true }
  delete message.sender
  return message
}

/** The hash of the owner's choice a page is read under, when a test says no other. */
export const CHOICE = "a".repeat(64)

/** Syncs one page of messages, with these conversations on the owner's signed list. */
export async function syncTexts(
  db: DatabaseSync,
  entityId: string,
  messages: MessagesMessage[],
  conversations: string[] = [MIRA_CHAT, TOBIN_CHAT, GROUP_CHAT]
): Promise<void> {
  const rowid = Math.max(
    storedCursor(db)?.rowid ?? 1,
    ...messages.map((message) => message.rowid)
  )
  await syncMessages({
    db,
    client: {
      sync: () =>
        Promise.resolve({
          choice: CHOICE,
          conversations,
          messages,
          nextCursor: { rowid, changedAt: "0" },
          more: false,
        }),
    },
    entities: { getDefaultEntityId: () => Promise.resolve(entityId) },
  })
}

/** A conversation as the gate describes its people; direct when it names one person. */
export const chatWith = (
  conversation: string,
  people: Record<string, string | null>,
  over: Partial<GateMessagesPeople["people"][number]> = {}
): GateMessagesPeople["people"][number] => ({
  conversation,
  group: Object.keys(people).length > 1,
  title: null,
  service: "iMessage",
  participants: Object.entries(people).map(([handle, name]) => ({
    handle,
    name,
  })),
  ...over,
})

/** Stores who is in these conversations, with the names the contacts give. */
export const namePeople = (
  db: DatabaseSync,
  people: GateMessagesPeople["people"]
): number => storePeople(db, { names: "known", people })

/** Stores the contacts name of Mira in her own conversation, unless told otherwise. */
export const nameMira = (db: DatabaseSync, name: string | null = "Mira Holt") =>
  namePeople(db, [chatWith(MIRA_CHAT, { [MIRA]: name })])

/** Every row of every table, to look for something that must not be stored. */
export const everyRow = (db: DatabaseSync): string =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map(({ name }) =>
      JSON.stringify(db.prepare(`SELECT * FROM "${String(name)}"`).all())
    )
    .join("\n")

/** Messages on the Mac behind a gate: what is written there, what is open, and what was asked. */
export class FakeMessages {
  /** In rowid order, as chat.db holds them. */
  messages: MessagesMessage[] = []
  open: string[] = []
  /** Names the owner's choice that opens them. */
  choice = CHOICE
  named: GateMessagesPeople["people"] = []
  /** The guids the owner deleted: no read returns them. */
  readonly deleted = new Set<string>()
  /** The reads of messages. A sweep's look at what is open asks for one message and is left out. */
  readonly syncs: GateMessagesSyncRequest[] = []
  peopleAsked = 0

  write(...messages: MessagesMessage[]): void {
    for (const message of messages)
      this.messages.push({ ...message, rowid: this.messages.length + 1 })
  }

  readonly client: MessagesClient = {
    sync: (request) => {
      if (request.limit > 1) this.syncs.push(request)
      const after = request.cursor?.rowid ?? 0
      const asked = request.only ?? this.open
      const left = this.messages.filter(
        ({ rowid, chat, guid }) =>
          rowid > after &&
          asked.includes(chat) &&
          this.open.includes(chat) &&
          !this.deleted.has(guid)
      )
      const messages = left.slice(0, request.limit)
      return Promise.resolve({
        choice: this.choice,
        conversations: this.open,
        messages,
        nextCursor: {
          rowid: messages.at(-1)?.rowid ?? after,
          changedAt: "0",
        },
        more: left.length > messages.length,
      })
    },
    present: ({ guids }) =>
      Promise.resolve({
        present: this.messages
          .filter(
            ({ guid, chat }) =>
              guids.includes(guid) &&
              this.open.includes(chat) &&
              !this.deleted.has(guid)
          )
          .map(({ guid }) => guid),
      }),
    people: () => {
      this.peopleAsked++
      return Promise.resolve({ names: "known", people: this.named })
    },
  }
}
