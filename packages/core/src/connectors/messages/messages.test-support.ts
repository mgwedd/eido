// Test support for text conversations: invented people at example.invalid and the fictional
// 555-01xx numbers, stored through the real sync.
import type { DatabaseSync } from "node:sqlite"
import type { MessagesMessage } from "@eido/schemas"
import { syncMessages } from "./sync"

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

/** Syncs one page of messages, with these conversations on the owner's signed list. */
export async function syncTexts(
  db: DatabaseSync,
  entityId: string,
  messages: MessagesMessage[],
  conversations: string[] = [MIRA_CHAT, TOBIN_CHAT, GROUP_CHAT]
): Promise<void> {
  await syncMessages({
    db,
    client: {
      sync: () =>
        Promise.resolve({
          conversations,
          messages,
          nextCursor: { rowid: 1, changedAt: "0" },
          more: false,
        }),
      present: ({ guids }) => Promise.resolve({ present: guids }),
    },
    entities: { getDefaultEntityId: () => Promise.resolve(entityId) },
  })
}
