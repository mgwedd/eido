import type { DatabaseSync } from "node:sqlite"
import { MESSAGES_CONNECTOR } from "../connectors/messages/sync"
import { threadSubjectId } from "../digest/thread"
import { tokenize } from "../index/text"
import { insertObligation } from "../ledger/store"
import { markedSenders } from "../mail/marks"
import { askPattern } from "./replies"
import { looksLikeRoleSender } from "./senders"

// Which text conversations wait for the owner's answer (#1420). Only conversations on the signed
// list are indexed, so every one here is approved. One conversation has at most one open row,
// however many texts came in.

/** A text older than this asks for nothing any more. */
export const TEXT_RECENCY_DAYS = 3
/** A question is left alone this long first: a conversation going on now needs no reminder. */
export const TEXT_QUIET_MINUTES = 10
const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
/** A phone number has more digits than any short code. */
const MIN_PHONE_DIGITS = 9
const MIN_NAME = 2

export interface TextRepliesConfig {
  db: DatabaseSync
  /** The owner's name: a group text counts when it uses the first name. */
  ownerName: string
  /** Patterns matched against the other person's handle, as for mail. */
  excludeSenders: readonly string[]
}

const LINK = /\bhttps?:\/\/\S+/giu
/** Said for effect, not to be answered. */
const RHETORICAL = /\bcan (?:you|u) (?:believe|imagine)\b[^?\n]*\??/giu
/** Asking the way people text, often without a question mark. */
const TEXTED_ASK =
  /\b(?:lmk|can u|could u|will u|r u|call me|text me|ring me)\b|^[ \t]*(?:(?:please|pls)\b|(?:can|could|would|will|are|do|did|have|should) (?:you|u|we|i)\b|(?:when|where|what time|which|who|how) (?:are|is|do|does|did|can|should|will|would)\b|any (?:chance|news)\b)/imu
const NEVER_MIND = /\b(?:never ?mind|nvm|ignore (?:that|my last)|forget it)\b/iu
/** Wording only an automated sender uses. */
const AUTOMATED =
  /\b(?:reply|text|sms)\s+["']?(?:stop|yes|y|no|n|c|help|\d)\b["']?\s+(?:to|for)\b|\bunsubscribe\b|\bopt[ -]?out\b|\b(?:msg|message) (?:&|and) data rates\b|\bdo not reply\b/iu
const NO_REPLY = /no[-_.]?reply|do[-_.]?not[-_.]?reply/iu

/** Whether a text asks the reader something. */
export function textAsks(body: string): boolean {
  const own = body.replace(LINK, " ").replace(RHETORICAL, " ")
  return askPattern.test(own) || TEXTED_ASK.test(own)
}

/** Whether a handle can be a person's: a whole phone number, or a mail address of no role. */
export function looksLikePerson(handle: string): boolean {
  if (/\s/u.test(handle)) return false
  if (handle.includes("@"))
    return !NO_REPLY.test(handle) && !looksLikeRoleSender(handle)
  return (
    /^\+?[\d().-]+$/u.test(handle) &&
    handle.replace(/\D/gu, "").length >= MIN_PHONE_DIGITS
  )
}

/**
 * Whether a chat is with one person. The sync names no participants, so the chat's own id decides
 * (`;-;` marks a direct one), and a second sender overrules it. The gate checks the participants
 * again when a text is proposed and when it is sent.
 */
export const isDirectChat = (
  chat: string,
  senders: Iterable<string>
): boolean => chat.includes(";-;") && new Set(senders).size <= 1

interface TextMessage {
  sha256: string
  guid: string
  sender: string | null
  fromMe: boolean
  replyTo: string | null
  at: number
  ingestedAt: number
  body: string
}

interface Chat {
  entityId: string
  chat: string
  messages: TextMessage[]
}

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null

/** The indexed texts since `since`, by conversation. A removed text has no facts, so it is not here. */
function recentChats(db: DatabaseSync, since: Date): Map<string, Chat> {
  const rows = db
    .prepare(
      `SELECT f.sha256, f.guid, f.chat, f.sender, f.from_me, f.reply_to,
         d.entity_id, d.ingested_at, t.body, t.occurred_at
       FROM message_facts f JOIN documents d ON d.sha256 = f.sha256
       JOIN document_text t ON t.sha256 = f.sha256
       WHERE d.entity_id IS NOT NULL AND t.occurred_at >= ?
       ORDER BY t.occurred_at, f.from_me, f.sha256`
    )
    // Whole seconds, so that both ways of writing a time compare the same.
    .all(since.toISOString().slice(0, 19))
  const chats = new Map<string, Chat>()
  for (const row of rows) {
    const entityId = String(row["entity_id"])
    const chat = String(row["chat"])
    const ref = textThreadId(entityId, chat)
    const known = chats.get(ref) ?? { entityId, chat, messages: [] }
    chats.set(ref, known)
    known.messages.push({
      sha256: String(row["sha256"]),
      guid: String(row["guid"]),
      sender: text(row["sender"]),
      fromMe: row["from_me"] === 1,
      replyTo: text(row["reply_to"]),
      at: Date.parse(String(row["occurred_at"])),
      ingestedAt: Date.parse(String(row["ingested_at"])),
      body: String(row["body"]),
    })
  }
  return chats
}

/** The ledger's thread id of a conversation. */
const textThreadId = (entityId: string, chat: string): string =>
  threadSubjectId({
    source: MESSAGES_CONNECTOR,
    entityId,
    threadId: `${MESSAGES_CONNECTOR}:${chat}`,
  })

type Asking = TextMessage & { sender: string }

/** Reads what the rules need to know about a chat beyond its recent texts. */
function chatReader(db: DatabaseSync): {
  answeredAt: (chat: string) => number
  senders: (chat: string) => string[]
  isOwn: (guid: string) => boolean
} {
  const answers = db.prepare(
    "SELECT max(sent_at) AS at FROM message_answers WHERE chat = ?"
  )
  const senders = db.prepare(
    "SELECT DISTINCT sender FROM message_facts WHERE chat = ? AND from_me = 0 AND sender IS NOT NULL"
  )
  const own = db.prepare(
    `SELECT 1 FROM message_facts WHERE guid = ? AND from_me = 1
     UNION ALL SELECT 1 FROM message_answers WHERE guid = ?`
  )
  return {
    /** When the owner last sent something without text, or 0. */
    answeredAt: (chat) => {
      const at = text(answers.get(chat)?.["at"])
      return at === null ? 0 : Date.parse(at)
    },
    senders: (chat) => senders.all(chat).map((row) => String(row["sender"])),
    isOwn: (guid) => own.get(guid, guid) !== undefined,
  }
}

/** The last text of a conversation that still waits for the owner's answer. */
function askingText(
  { chat, messages }: Chat,
  now: Date,
  cfg: TextRepliesConfig,
  read: ReturnType<typeof chatReader>,
  marked: ReadonlySet<string>
): Asking | undefined {
  const arrived = messages.filter((message) => message.at <= now.getTime())
  const answered = Math.max(
    read.answeredAt(chat),
    ...arrived.filter(({ fromMe }) => fromMe).map(({ at }) => at)
  )
  const direct = isDirectChat(chat, read.senders(chat))
  const [firstName = ""] = tokenize(cfg.ownerName)
  const askedInGroup = ({ body, replyTo }: TextMessage): boolean =>
    (firstName.length >= MIN_NAME && tokenize(body).includes(firstName)) ||
    (replyTo !== null && read.isOwn(replyTo))
  const excluded = cfg.excludeSenders.map((pattern) => new RegExp(pattern, "i"))

  let asking: Asking | undefined
  for (const message of arrived) {
    const { sender, body } = message
    if (message.fromMe || message.at <= answered || sender === null) continue
    if (NEVER_MIND.test(body) && asking?.sender === sender) asking = undefined
    if (
      textAsks(body) &&
      !AUTOMATED.test(body) &&
      looksLikePerson(sender) &&
      !excluded.some((pattern) => pattern.test(sender)) &&
      !marked.has(sender.toLowerCase()) &&
      (direct || askedInGroup(message))
    )
      asking = { ...message, sender }
  }
  return asking
}

interface StoredRow {
  id: number
  threadId: string
  open: boolean
  /** Open and as it was created: the owner has not reopened or changed it. */
  untouched: boolean
  guid: string
  chat: string | null
  /** When the text it was made from was sent, or null once that text was removed. */
  askedAt: number | null
  /** When the row was closed by a dismissal or by the owner, or null when a reply settled it. */
  closedAt: number | null
}

function textRows(db: DatabaseSync): StoredRow[] {
  return db
    .prepare(
      `SELECT o.id, o.thread_id, o.status, o.updated_at, o.resolution_reason, d.source_ref, f.chat, t.occurred_at,
         o.status = 'open' AND o.resolution_reason IS NULL AND o.updated_at IS d.ingested_at AS untouched
       FROM obligations o JOIN documents d ON d.sha256 = o.doc_id
       JOIN document_text t ON t.sha256 = o.doc_id
       LEFT JOIN message_facts f ON f.sha256 = o.doc_id
       WHERE d.source = ? AND o.direction = 'owed'`
    )
    .all(MESSAGES_CONNECTOR)
    .map((row) => ({
      id: Number(row["id"]),
      threadId: String(row["thread_id"]),
      open: row["status"] === "open",
      untouched: row["untouched"] === 1,
      guid: String(row["source_ref"]),
      chat: text(row["chat"]),
      askedAt:
        row["chat"] === null || typeof row["occurred_at"] !== "string"
          ? null
          : Date.parse(row["occurred_at"]),
      closedAt:
        row["status"] === "open" || row["resolution_reason"] === "replied"
          ? null
          : Date.parse(String(row["updated_at"])),
    }))
}

/**
 * Brings the owed text replies in line with the indexed conversations: a row the owner answered is
 * done, a row whose text is gone, too old or no longer asks is dismissed, and a conversation that
 * asks something gets one row. A row the owner changed is left as it is.
 */
export async function syncTextObligations(
  now: Date,
  cfg: TextRepliesConfig
): Promise<{ created: number; resolved: number; dismissed: number }> {
  const { db } = cfg
  if (db.isTransaction)
    throw new Error(
      "text obligation sync deferred while a ledger transaction is active"
    )
  const chats = recentChats(
    db,
    new Date(now.getTime() - TEXT_RECENCY_DAYS * DAY_MS)
  )
  const read = chatReader(db)
  const marked = markedSenders(db)
  const asking = new Map<string, Asking>()
  for (const [threadId, chat] of chats) {
    const message = askingText(chat, now, cfg, read, marked)
    if (message !== undefined) asking.set(threadId, message)
  }

  const run = { created: 0, resolved: 0, dismissed: 0 }
  const settle = db.prepare(
    "UPDATE obligations SET status = 'done', resolution_reason = 'replied' WHERE id = ?"
  )
  const dismiss = db.prepare(
    "UPDATE obligations SET status = 'dismissed' WHERE id = ?"
  )
  const sentAfter = db.prepare(
    `SELECT t.occurred_at AS at FROM message_facts f JOIN document_text t ON t.sha256 = f.sha256
     WHERE f.chat = ? AND f.from_me = 1 ORDER BY t.occurred_at DESC LIMIT 1`
  )
  const answeredSince = (chat: string, askedAt: number): boolean => {
    const at = text(sentAfter.get(chat)?.["at"])
    const last = Math.max(
      read.answeredAt(chat),
      at === null ? 0 : Date.parse(at)
    )
    return last >= askedAt && last <= now.getTime()
  }
  const closed: StoredRow[] = []
  const held = new Set<string>()
  const replaced = new Set<string>()
  for (const row of textRows(db)) {
    if (!row.open) closed.push(row)
    else if (!row.untouched) held.add(row.threadId)
    else if (row.chat === null || row.askedAt === null) {
      // The text was unsent, deleted, edited or its conversation left the list. An edit that
      // still asks gets a new row below, so this one does not count as closed.
      dismiss.run(row.id)
      run.dismissed++
      replaced.add(row.threadId)
    } else if (answeredSince(row.chat, row.askedAt)) {
      settle.run(row.id)
      run.resolved++
      closed.push(row)
    } else if (asking.has(row.threadId)) held.add(row.threadId)
    else {
      dismiss.run(row.id)
      run.dismissed++
      closed.push(row)
    }
  }

  for (const [threadId, message] of asking) {
    if (held.has(threadId)) continue
    if (
      !replaced.has(threadId) &&
      now.getTime() - message.at < TEXT_QUIET_MINUTES * MINUTE_MS
    )
      continue
    // What had already come in when a row was closed was closed with it.
    const settled = closed.some(
      (row) =>
        row.guid === message.guid ||
        (row.threadId === threadId &&
          row.closedAt !== null &&
          row.closedAt >= message.ingestedAt)
    )
    if (settled) continue
    await insertObligation(db, {
      entityId: chats.get(threadId)?.entityId ?? "",
      party: message.sender,
      action: `Reply to ${message.sender}`,
      dueAt: new Date(message.at + DAY_MS).toISOString().slice(0, 10),
      status: "open",
      docId: message.sha256,
      span: { start: 0, end: message.body.length },
      direction: "owed",
      threadId,
      anchorMessageId: message.sha256,
    })
    run.created++
  }
  return run
}
