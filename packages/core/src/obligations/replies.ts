import type { DatabaseSync } from "node:sqlite"
import { insertObligation } from "../ledger/store"
import type { ObligationDirection } from "../ledger/types"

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
const askPattern =
  /\?|\b(let me know|please confirm|please send|could you|can you|would you|please let me know|when can you|what do you think)\b/i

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

function sourceSpan(
  body: string,
  ask: boolean
): { start: number; end: number } | null {
  if (ask) {
    const match = askPattern.exec(body)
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

function automated(message: Message, sender: string): boolean {
  return (
    message.listUnsubscribe === true ||
    (message.autoSubmitted !== null && lower(message.autoSubmitted) !== "no") ||
    /^(bulk|list|junk)$/i.test(message.precedence ?? "") ||
    /no[-_.]?reply|do[-_.]?not[-_.]?reply/i.test(sender)
  )
}

function candidates(
  now: Date,
  cfg: RepliesConfig,
  grouped: ReadonlyMap<string, Message[]>,
  /** Anchors that already have an obligation, by `anchorKey`; their mail is not read again. */
  tracked: ReadonlySet<string>
): Candidate[] {
  const own = new Set(cfg.me.map(lower))
  const excluded = cfg.excludeSenders.map((pattern) => new RegExp(pattern, "i"))
  const text = cfg.db.prepare(
    "SELECT title, body FROM document_text WHERE sha256 = ?"
  )
  const result: Candidate[] = []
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
    const senders = last.addresses
      .filter((address) => address.role === "from")
      .map((address) => address.address)
    const sender = senders[0]
    if (sender === undefined) continue
    const isMine = own.has(lower(sender))
    let direction: ObligationDirection
    let days: number
    if (isMine) {
      direction = "waiting"
      days = cfg.waitingOn.afterDays
    } else {
      // Legacy records have no facts row. Unknown delivery headers never count as clean mail.
      if (last.listUnsubscribe === null || automated(last, sender)) continue
      const recipients = last.addresses
        .filter((address) => address.role === "to" || address.role === "cc")
        .map((address) => lower(address.address))
      if (!recipients.some((recipient) => own.has(recipient))) continue
      direction = "owed"
      days = cfg.repliesOwed.afterDays
    }
    const other = party(last.addresses, direction, own)
    if (other === null || excluded.some((pattern) => pattern.test(other)))
      continue
    if (tracked.has(anchorKey(last.entity, direction, last.messageId))) continue
    if (now.getTime() - last.occurred < days * dayMs) continue
    const stored: Row = text.get(last.sha) ?? {}
    const span = sourceSpan(
      string(stored, "body") ?? "",
      direction === "waiting"
    )
    if (span === null) continue
    result.push({
      title: string(stored, "title") ?? "",
      threadId: key,
      direction,
      anchorMessageId: last.messageId,
      party: other,
      entityId: last.entity,
      dueAt: new Date(last.occurred + days * dayMs).toISOString(),
      source: { docSha256: last.sha, messageId: last.messageId, ...span },
    })
  }
  return result
}

export function detectReplies(now: Date, cfg: RepliesConfig): ReplyCandidate[] {
  return candidates(now, cfg, groupedMessages(getMessages(cfg)), new Set())
}

export async function syncReplyObligations(
  now: Date,
  cfg: RepliesConfig
): Promise<{ created: number; resolved: number }> {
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
  const found = candidates(now, cfg, threads, tracked)
  const threadOf = new Map<string, Message[]>()
  for (const group of threads.values())
    for (const message of group)
      threadOf.set(`${message.entity}\u0000${message.messageId}`, group)
  const own = new Set(cfg.me.map(lower))
  // Resolve independently from qualification and delay: even a plain acknowledgment closes the
  // prior expectation as soon as it arrives. Dismissed obligations are never touched.
  const openRows = cfg.db
    .prepare(
      "SELECT id, entity_id, direction, thread_id, anchor_message_id, doc_id FROM obligations WHERE status = 'open' AND direction IS NOT NULL"
    )
    .all()
  let resolved = 0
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
    if (replied) {
      const id = number(row, "id")
      if (id === null) continue
      resolved += Number(
        cfg.db
          .prepare(
            "UPDATE obligations SET status = 'done', resolution_reason = 'replied' WHERE id = ? AND status = 'open'"
          )
          .run(id).changes
      )
    }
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
      dueAt: candidate.dueAt.slice(0, 10),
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
  return { created, resolved }
}
