import type { DatabaseSync } from "node:sqlite"
import { localParts } from "../brief/local-time"
import { ownerAddresses, sentPassPending } from "../connectors/mail/sent"
import { insertObligation } from "../ledger/store"
import type { ObligationDirection } from "../ledger/types"
import { markedSenders } from "../mail/marks"
import { looksLikeRoleSender } from "./senders"

export type ReplyCandidate = {
  threadId: string
  direction: ObligationDirection
  anchorMessageId: string
  party: string
  entityId: string
  dueAt: string
  source: { docSha256: string; messageId: string; start: number; end: number }
}

export type RepliesConfig = {
  db: DatabaseSync
  me: readonly string[]
  ownerEntityId?: string
  repliesOwed: { afterDays: number }
  waitingOn: { afterDays: number }
  excludeSenders: readonly string[]
}

type Row = Record<string, unknown>
type Address = { role: string; address: string }
/** What the rules read of a mail's headers. The three delivery facts are null when unknown. */
export type MailHeaders = {
  addresses: readonly Address[]
  listUnsubscribe: boolean | null
  autoSubmitted: string | null
  precedence: string | null
}
/** A candidate with the subject of its anchor mail, for the obligation's action. */
type Candidate = ReplyCandidate & { title: string }
type Message = {
  sha: string
  entity: string
  source: string
  occurred: number
  messageId: string
  inReplyTo: string | null
  threadId: string
  references: string[]
  addresses: Address[]
  mailboxes: string[]
  listUnsubscribe: boolean | null
  autoSubmitted: string | null
  precedence: string | null
}
const string = (row: Row, key: string): string | null =>
  typeof row[key] === "string" ? row[key] : null
const number = (row: Row, key: string): number | null =>
  typeof row[key] === "number" ? row[key] : null
const lower = (address: string): string => address.trim().toLowerCase()
const dayMs = 86_400_000
/** A mail older than this asks for nothing any more: no row is created, and an open one is retired. */
export const REPLY_RECENCY_DAYS = 30
// A question mark inside a link (`?utm=`) is followed by more of the link, so it does not count.
export const askPattern =
  /\?(?![\p{L}\p{N}=&%_#/])|\b(let me know|please confirm|please send|could you|can you|would you|please let me know|when can you|what do you think)\b/iu

/** The rows of a per-mail table grouped by mail, in the query's order. */
function bySha<T>(
  rows: readonly Row[],
  read: (row: Row) => T | undefined
): Map<string, T[]> {
  const grouped = new Map<string, T[]>()
  for (const row of rows) {
    const sha = string(row, "sha256")
    const value = read(row)
    if (sha === null || value === undefined) continue
    const list = grouped.get(sha)
    if (list === undefined) grouped.set(sha, [value])
    else list.push(value)
  }
  return grouped
}

/**
 * Every threaded mail, without its text: this runs over the whole mailbox on core's only thread, so
 * it makes three bulk queries, and a body is read only for a mail that needs an obligation.
 */
function getMessages(cfg: RepliesConfig): Message[] {
  const rows = cfg.db
    .prepare(
      `
      SELECT d.sha256, d.entity_id, d.source, t.occurred_at,
      t.message_id, t.in_reply_to, t.thread_id, t.references_json,
      f.list_unsubscribe, f.auto_submitted, f.precedence
    FROM documents d JOIN document_text t ON t.sha256 = d.sha256
    LEFT JOIN mail_message_facts f ON f.sha256 = d.sha256
    WHERE d.mime = 'message/rfc822' AND t.message_id IS NOT NULL AND t.thread_id IS NOT NULL
      AND t.occurred_at IS NOT NULL
  `
    )
    .all()
  const addresses = bySha(
    cfg.db
      .prepare(
        "SELECT sha256, role, address FROM mail_addresses ORDER BY sha256, role, position"
      )
      .all(),
    (row): Address | undefined => {
      const role = string(row, "role")
      const address = string(row, "address")
      return role === null || address === null ? undefined : { role, address }
    }
  )
  const mailboxes = bySha(
    cfg.db
      .prepare(
        "SELECT sha256, mailbox_id FROM mail_message_mailboxes ORDER BY sha256, mailbox_id"
      )
      .all(),
    (row) => string(row, "mailbox_id") ?? undefined
  )
  const messages: Message[] = []
  for (const raw of rows) {
    const row: Row = raw
    const sha = string(row, "sha256")
    const entity = string(row, "entity_id") ?? cfg.ownerEntityId ?? null
    const source = string(row, "source")
    const occurredText = string(row, "occurred_at")
    const occurred =
      occurredText === null ? Number.NaN : Date.parse(occurredText)
    const messageId = string(row, "message_id")
    const threadId = string(row, "thread_id")
    if (
      sha === null ||
      entity === null ||
      source === null ||
      !Number.isFinite(occurred) ||
      messageId === null ||
      threadId === null
    )
      continue
    const refsRaw = string(row, "references_json")
    let references: string[] = []
    if (refsRaw !== null) {
      try {
        const parsed: unknown = JSON.parse(refsRaw)
        if (
          Array.isArray(parsed) &&
          parsed.every((item) => typeof item === "string")
        )
          references = parsed
      } catch {
        references = []
      }
    }
    const flag = number(row, "list_unsubscribe")
    messages.push({
      sha,
      entity,
      source,
      occurred,
      messageId,
      threadId,
      references,
      addresses: addresses.get(sha) ?? [],
      mailboxes: mailboxes.get(sha) ?? [],
      inReplyTo: string(row, "in_reply_to"),
      listUnsubscribe: flag === null ? null : flag === 1,
      autoSubmitted: string(row, "auto_submitted"),
      precedence: string(row, "precedence"),
    })
  }
  return messages
}

/** Identifies the obligation a mail anchors: at most one per entity, direction and message. */
const anchorKey = (
  entityId: string,
  direction: string,
  messageId: string
): string => `${entityId}\u0000${direction}\u0000${messageId}`

function groupedMessages(messages: readonly Message[]): Map<string, Message[]> {
  const parent = new Map<string, string>()
  const key = (entity: string, messageId: string): string =>
    `${entity}\u0000${messageId}`
  const find = (node: string): string => {
    const current = parent.get(node)
    if (current === undefined) {
      parent.set(node, node)
      return node
    }
    if (current === node) return node
    const root = find(current)
    parent.set(node, root)
    return root
  }
  const join = (left: string, right: string): void => {
    const a = find(left)
    const b = find(right)
    if (a === b) return
    const first = a < b ? a : b
    const second = a < b ? b : a
    parent.set(second, first)
  }
  for (const message of messages) {
    const own = key(message.entity, message.messageId)
    find(own)
    for (const reference of message.references)
      join(own, key(message.entity, reference))
    if (message.inReplyTo !== null)
      join(own, key(message.entity, message.inReplyTo))
  }
  const nativeThreads = new Map<string, string>()
  for (const message of messages) {
    const own = key(message.entity, message.messageId)
    for (const mailboxId of message.mailboxes) {
      const nativeKey = `${message.entity}\u0000${message.source}\u0000${mailboxId}\u0000${message.threadId}`
      const prior = nativeThreads.get(nativeKey)
      if (prior === undefined) nativeThreads.set(nativeKey, own)
      else join(own, prior)
    }
  }
  const groups = new Map<string, Message[]>()
  for (const message of messages) {
    const root = find(key(message.entity, message.messageId))
    const group = groups.get(root)
    if (group === undefined) groups.set(root, [message])
    else group.push(message)
  }
  return groups
}

/** Where the text the sender quoted from an earlier mail starts. */
const quoteStart =
  /^[ \t]*(?:-{2,}[ \t]*(?:original|forwarded) message[ \t]*-{2,}|on\b[^\n]*(?:\n[^\n]*)?\bwrote:[ \t]*$)/im

/**
 * The body without quoted text, so a question someone else asked is not read as this mail's. Every
 * remaining character keeps its offset.
 */
function ownText(body: string): string {
  const cut = quoteStart.exec(body)?.index ?? body.length
  return body
    .slice(0, cut)
    .replace(/^[ \t]*>.*$/gm, (line) => " ".repeat(line.length))
}

function sourceSpan(
  body: string,
  ask: boolean
): { start: number; end: number } | null {
  if (ask) {
    const match = askPattern.exec(ownText(body))
    if (match === null) return null
    let start = body.lastIndexOf("\n", match.index) + 1
    let end = body.indexOf("\n", match.index)
    if (end < 0) end = body.length
    while (start < end && /\s/.test(body[start] ?? "")) start++
    while (end > start && /\s/.test(body[end - 1] ?? "")) end--
    return end > start ? { start, end } : null
  }
  const start = body.search(/\S/)
  if (start < 0) return null
  const newline = body.indexOf("\n", start)
  const end = newline < 0 ? body.length : newline
  return end > start ? { start, end } : null
}

function party(
  addresses: readonly Address[],
  direction: ObligationDirection,
  own: ReadonlySet<string>
): string | null {
  const roles = direction === "owed" ? ["from"] : ["to", "cc"]
  return (
    addresses.find(
      (entry) => roles.includes(entry.role) && !own.has(lower(entry.address))
    )?.address ?? null
  )
}

/** Whether a machine sent it, going by its delivery headers and its address. */
export function automated(
  message: Omit<MailHeaders, "addresses">,
  sender: string
): boolean {
  return (
    message.listUnsubscribe === true ||
    (message.autoSubmitted !== null && lower(message.autoSubmitted) !== "no") ||
    /^(bulk|list|junk)$/i.test(message.precedence ?? "") ||
    /no[-_.]?reply|do[-_.]?not[-_.]?reply/i.test(sender)
  )
}

const fromOf = (message: MailHeaders): string | undefined =>
  message.addresses.find((address) => address.role === "from")?.address

/**
 * Whether a received mail is from a person to the owner: `known` when the owner has written to the
 * sender, `stranger` when not, and null when it is bulk or automatic mail, is not addressed to the
 * owner, or comes from what looks like a service. `own` and `written` are in lower case.
 */
export function personSender(
  message: MailHeaders,
  own: ReadonlySet<string>,
  written: ReadonlySet<string>
): "known" | "stranger" | null {
  const sender = fromOf(message)
  if (sender === undefined || own.has(lower(sender))) return null
  // Legacy records have no facts row. Unknown delivery headers never count as clean mail.
  if (message.listUnsubscribe === null || automated(message, sender))
    return null
  const addressed = message.addresses.some(
    (address) =>
      (address.role === "to" || address.role === "cc") &&
      own.has(lower(address.address))
  )
  if (!addressed) return null
  if (written.has(lower(sender))) return "known"
  return looksLikeRoleSender(sender) ? null : "stranger"
}

/** Every address the owner has written to. */
function writtenTo(
  messages: Iterable<Message>,
  own: ReadonlySet<string>
): Set<string> {
  const written = new Set<string>()
  for (const message of messages) {
    const sender = fromOf(message)
    if (sender === undefined || !own.has(lower(sender))) continue
    for (const { role, address } of message.addresses)
      if (role === "to" || role === "cc" || role === "bcc")
        written.add(lower(address))
  }
  return written
}

/**
 * What one mail could ask of whom, from its headers and date alone. `asks` says the body must
 * still be asking something.
 */
type Expectation = {
  direction: ObligationDirection
  days: number
  party: string
  asks: boolean
}

/** What the rules know about addresses, all in lower case. */
type Senders = {
  own: ReadonlySet<string>
  /** Every address the owner has written to. */
  written: ReadonlySet<string>
  /** The senders the owner marked as not important. */
  marked: ReadonlySet<string>
}

const tooOld = (message: Message, now: Date): boolean =>
  now.getTime() - message.occurred > REPLY_RECENCY_DAYS * dayMs

function expectation(
  message: Message,
  now: Date,
  cfg: RepliesConfig,
  { own, written, marked }: Senders
): Expectation | null {
  const sender = fromOf(message)
  if (sender === undefined) return null
  if (tooOld(message, now)) return null
  const isMine = own.has(lower(sender))
  const direction: ObligationDirection = isMine ? "waiting" : "owed"
  let asks = isMine
  if (isMine) {
    // An automatic answer of the owner's own, such as an away note, waits for nothing.
    if (message.autoSubmitted !== null && lower(message.autoSubmitted) !== "no")
      return null
  } else {
    // The owner marked this sender as not important, so nothing of theirs waits for an answer.
    if (marked.has(lower(sender))) return null
    const person = personSender(message, own, written)
    if (person === null) return null
    // A stranger must be asking for something.
    asks = person === "stranger"
  }
  const other = party(message.addresses, direction, own)
  if (
    other === null ||
    cfg.excludeSenders.some((pattern) => new RegExp(pattern, "i").test(other))
  )
    return null
  return {
    direction,
    days: isMine ? cfg.waitingOn.afterDays : cfg.repliesOwed.afterDays,
    party: other,
    asks,
  }
}

type Text = { title: string; body: string }

/** The subject and body of the named mails, in one query. */
function textsOf(
  db: DatabaseSync,
  shas: readonly string[]
): ReadonlyMap<string, Text> {
  const rows = db
    .prepare(
      "SELECT sha256, title, body FROM document_text WHERE sha256 IN (SELECT value FROM json_each(?))"
    )
    .all(JSON.stringify(shas))
  return new Map(
    rows.map((row: Row) => [
      string(row, "sha256") ?? "",
      {
        title: string(row, "title") ?? "",
        body: string(row, "body") ?? "",
      },
    ])
  )
}

const asksSomething = (body: string): boolean => askPattern.test(ownText(body))

function candidates(
  now: Date,
  cfg: RepliesConfig,
  grouped: ReadonlyMap<string, Message[]>,
  senders: Senders,
  /** Anchors that already have an obligation, by `anchorKey`; their mail is not read again. */
  tracked: ReadonlySet<string>
): Candidate[] {
  const due: { key: string; last: Message; expected: Expectation }[] = []
  for (const [key, group] of grouped) {
    const eligible = group.filter(
      (message) => message.occurred <= now.getTime()
    )
    eligible.sort(
      (a, b) =>
        a.occurred - b.occurred ||
        a.messageId.localeCompare(b.messageId) ||
        a.sha.localeCompare(b.sha)
    )
    const last = eligible.at(-1)
    if (last === undefined) continue
    const expected = expectation(last, now, cfg, senders)
    if (expected === null) continue
    if (tracked.has(anchorKey(last.entity, expected.direction, last.messageId)))
      continue
    if (now.getTime() - last.occurred < expected.days * dayMs) continue
    due.push({ key, last, expected })
  }
  const texts = textsOf(
    cfg.db,
    due.map(({ last }) => last.sha)
  )
  const result: Candidate[] = []
  for (const { key, last, expected } of due) {
    const stored = texts.get(last.sha)
    if (stored === undefined) continue
    if (expected.asks && !asksSomething(stored.body)) continue
    // A waiting row cites the question itself, an owed row the mail's first line.
    const span = sourceSpan(stored.body, expected.direction === "waiting")
    if (span === null) continue
    result.push({
      title: stored.title,
      threadId: key,
      direction: expected.direction,
      anchorMessageId: last.messageId,
      party: expected.party,
      entityId: last.entity,
      dueAt: new Date(last.occurred + expected.days * dayMs).toISOString(),
      source: { docSha256: last.sha, messageId: last.messageId, ...span },
    })
  }
  return result
}

function sendersOf(
  cfg: RepliesConfig,
  threads: ReadonlyMap<string, Message[]>
): Senders {
  const own = ownerAddresses(cfg.db, cfg.me)
  return {
    own,
    written: writtenTo([...threads.values()].flat(), own),
    marked: markedSenders(cfg.db),
  }
}

export function detectReplies(now: Date, cfg: RepliesConfig): ReplyCandidate[] {
  const threads = groupedMessages(getMessages(cfg))
  return candidates(now, cfg, threads, sendersOf(cfg, threads), new Set())
}

/** A due date is a day of the owner's: `timezone` is the IANA zone they are in. */
export async function syncReplyObligations(
  now: Date,
  cfg: RepliesConfig & { timezone: string }
): Promise<{ created: number; resolved: number; dismissed: number }> {
  if (cfg.db.isTransaction) {
    throw new Error(
      "reply obligation sync deferred while a ledger transaction is active"
    )
  }
  const threads = groupedMessages(getMessages(cfg))
  const tracked = new Set(
    cfg.db
      .prepare(
        "SELECT entity_id, direction, anchor_message_id FROM obligations WHERE direction IS NOT NULL"
      )
      .all()
      .map((row) =>
        anchorKey(
          string(row, "entity_id") ?? "",
          string(row, "direction") ?? "",
          string(row, "anchor_message_id") ?? ""
        )
      )
  )
  const senders = sendersOf(cfg, threads)
  const { own } = senders
  // Until sent mail has been read through, an answered thread looks unanswered: nothing is
  // created, and only a row whose mail is too old is retired. What a reply already stored
  // settles is still settled.
  const pending = sentPassPending(cfg.db)
  const found = pending ? [] : candidates(now, cfg, threads, senders, tracked)
  const threadOf = new Map<string, Message[]>()
  for (const group of threads.values())
    for (const message of group)
      threadOf.set(`${message.entity}\u0000${message.messageId}`, group)
  // Resolve independently from qualification and delay: even a plain acknowledgment closes the
  // prior expectation as soon as it arrives. Only rows still as they were created are touched:
  // one the owner dismissed or completed is not open, and one they reopened carries a later
  // change time than its document.
  const openRows = cfg.db
    .prepare(
      `SELECT o.id, o.entity_id, o.direction, o.anchor_message_id, o.doc_id
       FROM obligations o JOIN documents d ON d.sha256 = o.doc_id
       WHERE o.status = 'open' AND o.direction IS NOT NULL
         AND o.resolution_reason IS NULL AND o.updated_at IS d.ingested_at`
    )
    .all()
  let resolved = 0
  const unanswered: {
    id: number
    direction: string
    anchor: Message
  }[] = []
  for (const row of openRows) {
    const entity = string(row, "entity_id")
    const direction = string(row, "direction")
    const anchor = string(row, "anchor_message_id") ?? ""
    const group =
      entity === null ? [] : (threadOf.get(`${entity}\u0000${anchor}`) ?? [])
    const anchorDocId = string(row, "doc_id")
    const anchorMessage = group.find(
      (message) => message.messageId === anchor && message.sha === anchorDocId
    )
    if (anchorMessage === undefined) continue
    const replied = group.some((message) => {
      if (
        message.occurred <= anchorMessage.occurred ||
        message.occurred > now.getTime()
      )
        return false
      const sender = message.addresses.find(
        (address) => address.role === "from"
      )?.address
      if (sender === undefined) return false
      const isMine = own.has(lower(sender))
      return (
        (direction === "owed" && isMine) || (direction === "waiting" && !isMine)
      )
    })
    const id = number(row, "id")
    if (id === null || direction === null) continue
    if (!replied) {
      unanswered.push({ id, direction, anchor: anchorMessage })
    } else {
      resolved += Number(
        cfg.db
          .prepare(
            "UPDATE obligations SET status = 'done', resolution_reason = 'replied' WHERE id = ? AND status = 'open'"
          )
          .run(id).changes
      )
    }
  }
  // Retires rows that today's rules would not create: the mail is too old, or nobody is waiting.
  let dismissed = 0
  const judged = unanswered
    .filter(({ anchor }) => !pending || tooOld(anchor, now))
    .map((row) => ({
      ...row,
      expected: expectation(row.anchor, now, cfg, senders),
    }))
  const texts = textsOf(
    cfg.db,
    judged.map(({ anchor }) => anchor.sha)
  )
  const dismiss = cfg.db.prepare(
    "UPDATE obligations SET status = 'dismissed' WHERE id = ? AND status = 'open'"
  )
  for (const { id, direction, anchor, expected } of judged) {
    if (
      expected?.direction === direction &&
      (!expected.asks || asksSomething(texts.get(anchor.sha)?.body ?? ""))
    )
      continue
    dismissed += Number(dismiss.run(id).changes)
  }
  let created = 0
  for (const candidate of found) {
    const partyName = candidate.party
    const action =
      candidate.direction === "waiting"
        ? `Waiting on ${partyName}: ${candidate.title}`
        : `Reply to ${partyName}`
    await insertObligation(cfg.db, {
      entityId: candidate.entityId,
      party: partyName,
      action,
      // The ledger persists UTC calendar dates; candidates preserve the full ISO timestamp.
      dueAt: localParts(new Date(candidate.dueAt), cfg.timezone).date,
      status: "open",
      docId: candidate.source.docSha256,
      span: {
        start: candidate.source.start,
        end: candidate.source.end,
        message_id: candidate.source.messageId,
      },
      direction: candidate.direction,
      threadId: candidate.threadId,
      anchorMessageId: candidate.anchorMessageId,
    })
    created++
  }
  return { created, resolved, dismissed }
}
