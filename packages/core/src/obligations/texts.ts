import { localParts } from "../brief/local-time"
import type { DatabaseSync } from "node:sqlite"
import { MESSAGES_CONNECTOR } from "../connectors/messages/sync"
import { threadSubjectId } from "../digest/thread"
import { rewordLines } from "../brief/store"
import { tokenize } from "../index/text"
import { insertObligation } from "../ledger/store"
import { markedSenders } from "../mail/marks"
import { clearMarks, covers, dismissedByClear, rowidOf } from "../texts/clear"
import type { ClearMark } from "../texts/clear"
import { peopleReader, shownAs } from "../texts/people"
import type { ChatPeople } from "../texts/people"
import { askPattern } from "./replies"
import { looksLikeRoleSender } from "./senders"

// Which text conversations wait for the owner's answer (#1420). Only conversations on the signed
// list are indexed, so every one here is approved. One conversation has at most one open row,
// however many texts came in.

/** A text older than this makes no owed reply any more. */
export const TEXT_RECENCY_DAYS = 14
/**
 * How long an owed reply has a due date. An older question still gets its drafts, but it is no news
 * and no deadline: without a date it is in no overdue list, and no brief counts it as new.
 */
export const TEXT_DUE_DAYS = 3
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

/** A due date is a day of the owner's: `timezone` is the IANA zone they are in. */
export type TextObligationsConfig = TextRepliesConfig & { timezone: string }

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
/** What a reaction looks like when it comes as a text. It quotes what the owner wrote. */
const REACTION =
  /^\s*(?:(?:liked|disliked|loved|laughed at|emphasized|questioned)\s+(?:["\u201c\u201e\u00ab]|an? (?:image|photo|movie|video|attachment|audio message|location)\b)|reacted\s+\S+\s+to\s|removed an? .{1,40} from\s)/iu
const NO_REPLY = /no[-_.]?reply|do[-_.]?not[-_.]?reply/iu

/** Whether a text is only a reaction to another one. */
export const isReaction = (body: string): boolean => REACTION.test(body)

/** Whether a text asks the reader something. */
export function textAsks(body: string): boolean {
  if (isReaction(body)) return false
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
 * Whether a chat is with one person. What the gate said about its people decides. Until it has, the
 * chat's own id does (`;-;` marks a direct one), and a second sender overrules it. The gate checks
 * the participants again when a text is proposed and when it is sent.
 */
export const isDirectChat = (
  chat: string,
  senders: Iterable<string>,
  known?: Pick<ChatPeople, "group" | "people">
): boolean =>
  known === undefined
    ? chat.includes(";-;") && new Set(senders).size <= 1
    : !known.group && known.people.length === 1

interface TextMessage {
  sha256: string
  guid: string
  sender: string | null
  fromMe: boolean
  replyTo: string | null
  at: number
  ingestedAt: number
  /** The message's row on the Mac, or null for one stored before that was kept. */
  macRowid: number | null
  body: string
}

/** The recent texts of one conversation, oldest first. */
export interface Chat {
  /** The ledger's id of the conversation. */
  threadId: string
  entityId: string
  chat: string
  messages: TextMessage[]
}

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null

/** The indexed texts since `since`, by conversation. A removed text has no facts, so it is not here. */
export function recentChats(db: DatabaseSync, since: Date): Map<string, Chat> {
  const rows = db
    .prepare(
      `SELECT f.sha256, f.guid, f.chat, f.sender, f.from_me, f.reply_to, f.mac_rowid,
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
    const known = chats.get(ref) ?? {
      threadId: ref,
      entityId,
      chat,
      messages: [],
    }
    chats.set(ref, known)
    known.messages.push({
      sha256: String(row["sha256"]),
      guid: String(row["guid"]),
      sender: text(row["sender"]),
      fromMe: row["from_me"] === 1,
      replyTo: text(row["reply_to"]),
      at: Date.parse(String(row["occurred_at"])),
      ingestedAt: Date.parse(String(row["ingested_at"])),
      macRowid: rowidOf(row["mac_rowid"]),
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

/** A text someone else wrote. */
export type Received = TextMessage & { sender: string }

/** What the rules need to know about a conversation beyond its recent texts. */
export interface ChatRules {
  now: Date
  /** When the owner last sent something without text, or 0. */
  answeredAt: (chat: string) => number
  isDirect: (chat: string) => boolean
  isOwn: (guid: string) => boolean
  cleared: ReadonlyMap<string, ClearMark>
  /** The owner's first name, folded, or null when it is too short to look for. */
  firstName: string | null
  /** Whether texts of this handle can wait for an answer at all. */
  canWait: (handle: string) => boolean
}

export function chatRules(now: Date, cfg: TextRepliesConfig): ChatRules {
  const { db } = cfg
  const answers = db.prepare(
    "SELECT max(sent_at) AS at FROM message_answers WHERE chat = ?"
  )
  const senders = db.prepare(
    "SELECT DISTINCT sender FROM message_facts WHERE chat = ? AND from_me = 0 AND sender IS NOT NULL"
  )
  const own = db.prepare(
    `SELECT 1 FROM document_heads h JOIN message_facts f ON f.sha256 = h.sha256
       WHERE h.source = ? AND h.source_ref = ? AND f.from_me = 1
     UNION ALL SELECT 1 FROM message_answers WHERE guid = ?`
  )
  const people = peopleReader(db)
  const marked = markedSenders(db)
  const excluded = cfg.excludeSenders.map((pattern) => new RegExp(pattern, "i"))
  const [firstName = ""] = tokenize(cfg.ownerName)
  return {
    now,
    answeredAt: (chat) => {
      const at = text(answers.get(chat)?.["at"])
      return at === null ? 0 : Date.parse(at)
    },
    isDirect: (chat) => {
      const known = people(chat)
      return isDirectChat(
        chat,
        known === undefined
          ? senders.all(chat).map((row) => String(row["sender"]))
          : [],
        known
      )
    },
    isOwn: (guid) => own.get(MESSAGES_CONNECTOR, guid, guid) !== undefined,
    cleared: clearMarks(db),
    firstName: firstName.length >= MIN_NAME ? firstName : null,
    canWait: (handle) =>
      looksLikePerson(handle) &&
      !excluded.some((pattern) => pattern.test(handle)) &&
      !marked.has(handle.toLowerCase()),
  }
}

/** What waits for the owner in a conversation. */
export interface OpenTexts {
  /** The texts from people since the owner last wrote or cleared it, oldest first. */
  received: Received[]
  /** The last of them that still asks something. */
  asking?: Received
}

/** The texts of a conversation that the owner has not answered. In a group, only those to the owner. */
export function openTexts(
  { chat, messages }: Chat,
  rules: ChatRules
): OpenTexts {
  const arrived = messages.filter(({ at }) => at <= rules.now.getTime())
  let answered = rules.answeredAt(chat)
  for (const { fromMe, at } of arrived)
    if (fromMe && at > answered) answered = at
  const mark = rules.cleared.get(chat)
  const direct = rules.isDirect(chat)
  const toOwner = ({ body, replyTo }: TextMessage): boolean =>
    (rules.firstName !== null && tokenize(body).includes(rules.firstName)) ||
    (replyTo !== null && rules.isOwn(replyTo))

  const received: Received[] = []
  let asking: Received | undefined
  for (const message of arrived) {
    const { sender, body } = message
    if (message.fromMe || message.at <= answered || sender === null) continue
    if (mark !== undefined && covers(mark, message)) continue
    if (NEVER_MIND.test(body) && asking?.sender === sender) asking = undefined
    if (
      AUTOMATED.test(body) ||
      !rules.canWait(sender) ||
      !(direct || toOwner(message))
    )
      continue
    const text = { ...message, sender }
    received.push(text)
    if (textAsks(body)) asking = text
  }
  return { received, ...(asking === undefined ? {} : { asking }) }
}

interface StoredRow {
  id: number
  threadId: string
  open: boolean
  dismissed: boolean
  /** Open and as it was created: the owner has not reopened or changed it. */
  untouched: boolean
  party: string | null
  action: string
  dated: boolean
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
      `SELECT o.id, o.thread_id, o.party, o.action, o.due_at, o.status, o.updated_at,
         o.resolution_reason, d.source_ref, f.chat, t.occurred_at,
         o.status = 'open' AND o.resolution_reason IS NULL
           AND (o.updated_at IS d.ingested_at OR o.updated_at IS t.occurred_at) AS untouched
       FROM obligations o JOIN documents d ON d.sha256 = o.doc_id
       JOIN document_text t ON t.sha256 = o.doc_id
       LEFT JOIN message_facts f ON f.sha256 = o.doc_id
       WHERE d.source = ? AND o.direction = 'owed'`
    )
    .all(MESSAGES_CONNECTOR)
    .map((row) => ({
      id: Number(row["id"]),
      threadId: text(row["thread_id"]) ?? "",
      open: row["status"] === "open",
      dismissed: row["status"] === "dismissed",
      untouched: row["untouched"] === 1,
      party: text(row["party"]),
      action: String(row["action"]),
      dated: row["due_at"] !== null,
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

/** The chat an owed text reply is about, which its row still says once its text is gone. */
function chatOfRow({ chat, threadId }: StoredRow): string {
  if (chat !== null) return chat
  const key: unknown = JSON.parse(threadId)
  const id: unknown = Array.isArray(key) ? key[2] : undefined
  return String(id).slice(MESSAGES_CONNECTOR.length + 1)
}

/** What is left of a reply, in its row and in the stored briefs, once its conversation closed. */
const CLOSED_REPLY = "Reply in a closed conversation"

/**
 * Names the person in each row's action line. A row whose conversation closed says no more who it
 * was with: the handle goes too, and the thread's id, which holds it.
 */
function labelRows(db: DatabaseSync, rows: readonly StoredRow[]): void {
  const people = peopleReader(db)
  const open = db.prepare("SELECT 1 FROM message_chats WHERE chat = ?")
  const update = db.prepare("UPDATE obligations SET action = ? WHERE id = ?")
  const closed: number[] = []
  for (const row of rows) {
    if (row.party === null) continue
    const chat = chatOfRow(row)
    if (open.get(chat) === undefined) {
      closed.push(row.id)
      continue
    }
    const action = replyAction(people(chat), row.party)
    if (action !== row.action) update.run(action, row.id)
  }
  if (closed.length === 0) return
  // The briefs first: a row that still has its party is looked at again.
  rewordLines(db, closed, CLOSED_REPLY)
  const forget = db.prepare(
    "UPDATE obligations SET party = NULL, thread_id = NULL, action = ? WHERE id = ?"
  )
  for (const id of closed) forget.run(CLOSED_REPLY, id)
}

const replyAction = (known: ChatPeople | undefined, handle: string): string =>
  `Reply to ${shownAs(
    handle,
    known?.people.find(
      (person) => person.handle.toLowerCase() === handle.toLowerCase()
    )?.name ?? null
  )}`

/**
 * Brings the owed text replies in line with the indexed conversations: a row the owner answered is
 * done, a row whose text is gone, too old or no longer asks is dismissed, and a conversation that
 * asks something gets one row. A row the owner changed is left as it is.
 */
export async function syncTextObligations(
  now: Date,
  cfg: TextObligationsConfig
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
  const rules = chatRules(now, cfg)
  const asking = new Map<string, Received>()
  for (const [threadId, chat] of chats) {
    const message = openTexts(chat, rules).asking
    if (message !== undefined) asking.set(threadId, message)
  }

  const run = { created: 0, resolved: 0, dismissed: 0 }
  const settle = db.prepare(
    "UPDATE obligations SET status = 'done', resolution_reason = 'replied' WHERE id = ?"
  )
  const dismiss = db.prepare(
    "UPDATE obligations SET status = 'dismissed' WHERE id = ?"
  )
  // Dated as the text itself, a row is neither overdue nor new to a brief, and still untouched.
  const undate = db.prepare(
    `UPDATE obligations SET due_at = NULL, updated_at =
       (SELECT occurred_at FROM document_text WHERE sha256 = obligations.doc_id) WHERE id = ?`
  )
  const isOld = (at: number): boolean =>
    now.getTime() - at > TEXT_DUE_DAYS * DAY_MS
  const sentAfter = db.prepare(
    `SELECT t.occurred_at AS at FROM message_facts f JOIN document_text t ON t.sha256 = f.sha256
     WHERE f.chat = ? AND f.from_me = 1 ORDER BY t.occurred_at DESC LIMIT 1`
  )
  const answeredSince = (chat: string, askedAt: number): boolean => {
    const at = text(sentAfter.get(chat)?.["at"])
    const last = Math.max(
      rules.answeredAt(chat),
      at === null ? 0 : Date.parse(at)
    )
    return last >= askedAt && last <= now.getTime()
  }
  const people = peopleReader(db)
  const cleared = dismissedByClear(db)
  const closedGuids = new Set<string>()
  const closedAt = new Map<string, number>()
  const close = (row: StoredRow): void => {
    closedGuids.add(row.guid)
    // What the owner cleared ends where their mark does, and not when they pressed the button.
    if (row.closedAt !== null && !cleared.has(row.id))
      closedAt.set(
        row.threadId,
        Math.max(row.closedAt, closedAt.get(row.threadId) ?? 0)
      )
  }
  const held = new Set<string>()
  const replaced = new Set<string>()
  const rows = textRows(db)
  labelRows(db, rows)
  for (const row of rows) {
    if (!row.open) {
      // One that was dismissed because its text went says nothing of a text that came back.
      if (row.chat !== null || !row.dismissed) close(row)
    } else if (!row.untouched) held.add(row.threadId)
    else if (row.chat === null || row.askedAt === null) {
      // The text was unsent, deleted, edited or its conversation left the list. An edit that
      // still asks gets a new row below, so this one does not count as closed.
      dismiss.run(row.id)
      run.dismissed++
      replaced.add(row.threadId)
    } else if (answeredSince(row.chat, row.askedAt)) {
      settle.run(row.id)
      run.resolved++
      close(row)
    } else if (asking.has(row.threadId)) {
      held.add(row.threadId)
      if (row.dated && isOld(row.askedAt)) undate.run(row.id)
    } else {
      dismiss.run(row.id)
      run.dismissed++
      close(row)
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
    if (
      closedGuids.has(message.guid) ||
      (closedAt.get(threadId) ?? -Infinity) >= message.ingestedAt
    )
      continue
    const id = await insertObligation(db, {
      entityId: chats.get(threadId)?.entityId ?? "",
      party: message.sender,
      action: replyAction(
        people(chats.get(threadId)?.chat ?? ""),
        message.sender
      ),
      dueAt: localParts(new Date(message.at + DAY_MS), cfg.timezone).date,
      status: "open",
      docId: message.sha256,
      span: { start: 0, end: message.body.length },
      direction: "owed",
      threadId,
      anchorMessageId: message.sha256,
    })
    if (isOld(message.at)) undate.run(id)
    run.created++
  }
  return run
}
