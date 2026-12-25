import type { DatabaseSync } from "node:sqlite"
import type { CoreApiReplyPreparation } from "@eido/schemas"
import { MESSAGES_CONNECTOR } from "../connectors/messages/sync"
import { sha256Hex } from "../digest/fingerprint"
import { threadKeyOf, threadSubjectId } from "../digest/thread"
import type { ThreadKey } from "../digest/thread"
import { isDirectChat } from "../obligations/texts"
import { peopleReader, shownAs } from "../texts/people"
import { replyFingerprint, replyTarget, threadMails } from "./thread"
import type { OwedThread } from "./thread"

// A text conversation with an owed reply (#1420), read from the synced messages. Who a text goes to
// and over which service come from here; the model has no say in either.

/** The texts a reply is written from: the recent part of a conversation, never all of it. */
export const CONVERSATION_WINDOW = 30

export interface ConversationText {
  sha256: string
  guid: string
  date: string
  /** The other person's handle, or null when the owner wrote it. */
  sender: string | null
  /** The name the owner's contacts give that handle: a label, never who a text goes to. */
  name: string | null
  body: string
}

/** Who wrote a text, as the model reads it. */
export const writtenBy = ({ sender, name }: ConversationText): string =>
  sender === null ? "owner" : shownAs(sender, name)

export interface TextTarget {
  conversation: string
  /** The one person a direct conversation is with, or null for a group. */
  to: string | null
  /** What a text can be sent over, or null when it can only be copied. */
  service: "iMessage" | "SMS" | null
  copyOnly?: NonNullable<CoreApiReplyPreparation["copyOnly"]>
  /** The text the reply is owed on. */
  sha256: string
}

export const isConversation = (key: ThreadKey): boolean =>
  key.source === MESSAGES_CONNECTOR

/** The thread key of a conversation, by which its texts are read. */
export const conversationKey = ({
  entityId,
  chat,
}: {
  entityId: string
  chat: string
}): ThreadKey => ({
  source: MESSAGES_CONNECTOR,
  entityId,
  threadId: `${MESSAGES_CONNECTOR}:${chat}`,
})

/** The chat a conversation's thread id names. */
export const chatOf = (key: ThreadKey): string =>
  key.threadId.slice(MESSAGES_CONNECTOR.length + 1)

/** The newest texts of a conversation, oldest first. A removed text has no facts, so it is left out. */
export function conversationTexts(
  db: DatabaseSync,
  key: ThreadKey
): ConversationText[] {
  const names = new Map(
    peopleReader(db)(chatOf(key))?.people.map(({ handle, name }) => [
      handle.toLowerCase(),
      name,
    ])
  )
  return db
    .prepare(
      `SELECT f.sha256, f.guid, f.sender, f.from_me, t.body, t.occurred_at
       FROM message_facts f JOIN documents d ON d.sha256 = f.sha256
       JOIN document_text t ON t.sha256 = f.sha256
       WHERE f.chat = ? AND d.entity_id IS ?
       ORDER BY t.occurred_at DESC, f.from_me DESC, f.sha256 DESC LIMIT ?`
    )
    .all(chatOf(key), key.entityId, CONVERSATION_WINDOW)
    .reverse()
    .map((row) => {
      const sender = row["from_me"] === 1 ? null : String(row["sender"])
      return {
        sha256: String(row["sha256"]),
        guid: String(row["guid"]),
        date: String(row["occurred_at"]),
        sender,
        name: names.get(sender?.toLowerCase() ?? "") ?? null,
        body: String(row["body"]),
      }
    })
}

/**
 * Who a text would go to: the other person of a direct conversation, on the service they last used.
 * It is their handle, from the gate's list of participants or, without one, from their newest text.
 */
export function textTarget(
  db: DatabaseSync,
  thread: Pick<OwedThread, "key" | "anchorSha256">
): TextTarget {
  const conversation = chatOf(thread.key)
  const rows = db
    .prepare(
      `SELECT f.sender, f.service FROM message_facts f
       JOIN document_text t ON t.sha256 = f.sha256
       WHERE f.chat = ? AND f.from_me = 0 AND f.sender IS NOT NULL
       ORDER BY t.occurred_at DESC, f.sha256 DESC`
    )
    .all(conversation)
  const base = { conversation, sha256: thread.anchorSha256 }
  const newest = rows[0]
  const known = peopleReader(db)(conversation)
  if (
    newest === undefined ||
    !isDirectChat(
      conversation,
      rows.map((row) => String(row["sender"])),
      known
    )
  )
    return { ...base, to: null, service: null, copyOnly: "group" }
  const to = known?.people[0]?.handle ?? String(newest["sender"])
  const service = newest["service"]
  return service === "iMessage" || service === "SMS"
    ? { ...base, to, service }
    : { ...base, to, service: null, copyOnly: "service" }
}

/**
 * An open conversation as the thread a text of the owner's goes to, on the newest text someone else
 * wrote in it. Undefined when it is not open, or nobody else wrote there.
 */
export function openConversation(
  db: DatabaseSync,
  chat: string
): Pick<OwedThread, "ref" | "key" | "anchorSha256"> | undefined {
  const newest = db
    .prepare(
      `SELECT f.sha256 FROM message_chats c JOIN message_facts f ON f.chat = c.chat
       JOIN document_text t ON t.sha256 = f.sha256
       WHERE c.chat = ? AND f.from_me = 0 AND f.sender IS NOT NULL
       ORDER BY t.occurred_at DESC, f.sha256 DESC LIMIT 1`
    )
    .get(chat)?.["sha256"]
  if (typeof newest !== "string") return undefined
  const key = threadKeyOf(db, newest)
  return key === undefined
    ? undefined
    : { ref: threadSubjectId(key), key, anchorSha256: newest }
}

/** Bumped when the prompt or the checks for texts change, which makes them be prepared again. */
const TEXT_PREPARATION_VERSION = "text-v3"

/** What a text is known by to a preparation: its version, and who the owner sees it is from. */
export const textKeys = (
  texts: readonly ConversationText[]
): [string, string | null][] => texts.map(({ sha256, name }) => [sha256, name])

/** What a conversation's preparation depends on: its recent texts and where a reply can go. */
export const textFingerprint = (
  texts: readonly ConversationText[],
  target: TextTarget
): string =>
  sha256Hex(
    JSON.stringify([
      TEXT_PREPARATION_VERSION,
      textKeys(texts),
      target.to,
      target.service,
      target.copyOnly ?? null,
    ])
  )

/** The fingerprint a current preparation of this thread carries. */
export function currentFingerprint(
  db: DatabaseSync,
  thread: OwedThread
): string {
  if (isConversation(thread.key))
    return textFingerprint(
      conversationTexts(db, thread.key),
      textTarget(db, thread)
    )
  const mails = threadMails(db, thread.key)
  return replyFingerprint(mails, replyTarget(mails, thread.anchorSha256))
}
