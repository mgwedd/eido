import type { DatabaseSync } from "node:sqlite"
import { ownerAddresses } from "../connectors/mail/sent"
import { senderKey, markedSenders } from "../mail/marks"
import type { MailOwner } from "../mail/list"
import { personSender } from "../obligations/replies"
import type { MailHeaders } from "../obligations/replies"
import { owedThreads } from "../prepared/thread"
import { storedEntries } from "./store"
import type { StoredEntry } from "./store"

// Reads everything the sorting rules look at, for the whole inbox at once: a fixed number of
// queries, each driven by the inbox or its threads, whatever the size of either.

/** Signals that say who sent a mail is a lie. The other two are common in honest newsletters. */
const FORGED: ReadonlySet<string> = new Set([
  "spf_fail",
  "dkim_fail",
  "dmarc_fail",
  "display_name_address",
  "punycode_domain",
  "mixed_script_domain",
  "lookalike_domain",
])
/** How far the mailbox's date and the indexed one may be apart: a slow delivery. */
const DATE_SLACK_MS = 2 * 86_400_000
/** An open obligation due longer ago than this no longer holds its mail. */
const DUE_BEFORE_DAYS = 60

/** An indexed mail, as far as the rules need it. */
export interface Mail {
  sha256: string
  /** In lower case; empty when it names none. */
  sender: string
  subject: string
  date: string | null
  /** The owner wrote it. */
  own: boolean
  /** From a person to the owner, by the rules of reply tracking. */
  person: "known" | "stranger" | null
  /** Sent to many, or by a program, by its own headers. */
  bulk: "list" | "automatic" | null
  /** It answers another mail. */
  reply: boolean
  /** A service passed on what a person did: "Ada via Example Docs". */
  via: boolean
  suspicious: boolean
  /** Its provider's check does not show that it is from its sender. */
  unproven: boolean
}

export interface InboxMessage extends StoredEntry {
  thread: string
  /** Undefined while the message is not indexed. */
  mail: Mail | undefined
  /** What is indexed may not be this message, or it is one of two that claim to be the same. */
  unclear: boolean
  /** The gate cannot be told exactly which message this is. */
  stuck: boolean
}

/** Whether a message is its sender's own word: a forged one, or one not known for sure, is not. */
export const isTheirs = (
  message: InboxMessage
): message is InboxMessage & { mail: Mail } =>
  message.mail !== undefined && !message.mail.suspicious && !message.unclear

export interface Facts {
  messages: InboxMessage[]
  /** The indexed mail of the inbox's threads that is not in the inbox. */
  elsewhere: ReadonlyMap<string, readonly Mail[]>
  own: ReadonlySet<string>
  /** Every address the owner has written to. */
  written: ReadonlySet<string>
  /** The senders the owner marked as not important. */
  marked: ReadonlySet<string>
  /** The threads with an open owed reply, and with another open obligation. */
  owed: ReadonlySet<string>
  due: ReadonlySet<string>
}

type Row = Record<string, unknown>
const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null

export const threadKey = (source: string, threadId: string): string =>
  `${source}\0${threadId}`

const RE =
  /^\s*(?:re|aw|sv|vs|antw|r|rif|res|odp|tr|wg|fwd?|enc)\s*(?:\[\d+\])?:/i

const COLUMNS = `t.sha256, d.source, t.title, t.occurred_at, t.in_reply_to, t.thread_id,
  f.list_unsubscribe, f.auto_submitted, f.precedence`

function bulkOf(headers: MailHeaders): Mail["bulk"] {
  if (headers.listUnsubscribe === true) return "list"
  if (/^(?:bulk|list|junk)$/i.test(headers.precedence ?? "")) return "list"
  const auto = headers.autoSubmitted?.trim().toLowerCase()
  return auto !== undefined && auto !== "no" ? "automatic" : null
}

/** Every address the owner has written to. */
function writtenTo(
  db: DatabaseSync,
  own: ReadonlySet<string>
): ReadonlySet<string> {
  return new Set(
    db
      .prepare(
        `SELECT DISTINCT lower(trim(a.address)) AS address
         FROM (SELECT value FROM json_each(?)) me
         CROSS JOIN mail_addresses f ON lower(trim(f.address)) = me.value AND f.role = 'from'
         CROSS JOIN mail_addresses a ON a.sha256 = f.sha256 AND a.role IN ('to', 'cc', 'bcc')`
      )
      .all(JSON.stringify([...own]))
      .map((row) => String(row["address"]))
  )
}

/** Reads rows of indexed mail into `Mail`, with their addresses, signals and names. */
function mailReader(
  db: DatabaseSync,
  shas: readonly string[],
  own: ReadonlySet<string>,
  written: ReadonlySet<string>,
  excluded: (sender: string) => boolean
): (row: Row) => Mail {
  const list = JSON.stringify(shas)
  const wanted = "CROSS JOIN json_each(?) w"
  const addresses = new Map<string, { role: string; address: string }[]>()
  for (const row of db
    .prepare(
      `SELECT a.sha256, a.role, a.address FROM json_each(?) w
       CROSS JOIN mail_addresses a ON a.sha256 = w.value ORDER BY a.sha256, a.role, a.position`
    )
    .all(list)) {
    const sha = String(row["sha256"])
    const entry = { role: String(row["role"]), address: String(row["address"]) }
    const known = addresses.get(sha)
    if (known === undefined) addresses.set(sha, [entry])
    else known.push(entry)
  }
  const signals = new Map<string, "forged" | "odd">()
  for (const row of db
    .prepare(
      `SELECT s.sha256, s.kind FROM mail_message_signals s ${wanted} WHERE s.sha256 = w.value`
    )
    .all(list)) {
    const sha = String(row["sha256"])
    if (FORGED.has(String(row["kind"]))) signals.set(sha, "forged")
    else if (!signals.has(sha)) signals.set(sha, "odd")
  }
  const via = new Set(
    db
      .prepare(
        `SELECT DISTINCT n.sha256 FROM json_each(?) w
         CROSS JOIN name_keys n ON n.sha256 = w.value
         WHERE n.role = 'from' AND n.name LIKE '% via %'`
      )
      .all(list)
      .map((row) => String(row["sha256"]))
  )
  const unproven = new Set(
    db
      .prepare(
        `SELECT c.sha256 FROM json_each(?) w
         CROSS JOIN mail_checks c ON c.sha256 = w.value WHERE c.vouched = 0`
      )
      .all(list)
      .map((row) => String(row["sha256"]))
  )
  return (row) => {
    const sha256 = String(row["sha256"])
    const flag = row["list_unsubscribe"]
    const headers: MailHeaders = {
      addresses: addresses.get(sha256) ?? [],
      listUnsubscribe: typeof flag === "number" ? flag === 1 : null,
      autoSubmitted: text(row["auto_submitted"]),
      precedence: text(row["precedence"]),
    }
    const from = headers.addresses.find(({ role }) => role === "from")?.address
    const sender = from === undefined ? "" : senderKey(from)
    const subject = text(row["title"]) ?? ""
    const bulk = bulkOf(headers)
    const signal = signals.get(sha256)
    return {
      sha256,
      sender,
      subject,
      date: text(row["occurred_at"]),
      own: own.has(sender),
      person: excluded(sender)
        ? null
        : written.has(sender)
          ? "known"
          : personSender(headers, own, written),
      bulk,
      reply: text(row["in_reply_to"]) !== null || RE.test(subject),
      via: via.has(sha256),
      suspicious: signal === "forged" || (signal === "odd" && bulk === null),
      unproven: unproven.has(sha256),
    }
  }
}

const time = (date: string | null): number =>
  date === null ? Number.NaN : Date.parse(date)

/** Whether two inbox messages claim one Message-ID but are not one message. */
function clashes(entries: readonly StoredEntry[]): ReadonlySet<string> {
  const seen = new Map<string, StoredEntry>()
  const clashing = new Set<string>()
  for (const entry of entries) {
    const key = refKey(entry)
    const first = seen.get(key)
    if (first === undefined) seen.set(key, entry)
    else if (
      first.sender !== entry.sender ||
      time(first.date) !== time(entry.date)
    )
      clashing.add(key)
  }
  return clashing
}

const refKey = ({ source, mailbox, ref }: StoredEntry): string =>
  JSON.stringify([source, mailbox, ref])

/** Whether the indexed mail says something else of itself than the mailbox does. */
function differs(entry: StoredEntry, mail: Mail): boolean {
  if (entry.sender !== "" && entry.sender !== mail.sender) return true
  const apart = Math.abs(time(entry.date) - time(mail.date))
  return Number.isFinite(apart) && apart > DATE_SLACK_MS
}

/** Threads that hold mail an open obligation other than a reply came from. */
function dueThreads(db: DatabaseSync, now: Date): ReadonlySet<string> {
  const since = new Date(now.getTime() - DUE_BEFORE_DAYS * 86_400_000)
    .toISOString()
    .slice(0, 10)
  return new Set(
    db
      .prepare(
        `SELECT DISTINCT d.source, coalesce(p.thread_id, t.thread_id) AS thread_id,
           coalesce(p.sha256, t.sha256) AS sha256
         FROM obligations o
         JOIN documents d ON d.sha256 = o.doc_id
         JOIN document_text t ON t.sha256 = o.doc_id
         LEFT JOIN documents m ON m.source = d.source AND m.source_ref = t.attachment_of
         LEFT JOIN document_text p ON p.sha256 = m.sha256
         WHERE o.status = 'open' AND o.direction IS NULL
           AND (o.due_at IS NULL OR o.due_at >= ?)`
      )
      .all(since)
      .map((row) => {
        const threadId = text(row["thread_id"])
        return threadId === null
          ? String(row["sha256"])
          : threadKey(String(row["source"]), threadId)
      })
  )
}

export function readFacts(
  db: DatabaseSync,
  owner: MailOwner,
  now: Date
): Facts {
  const own = ownerAddresses(db, owner.addresses)
  const written = writtenTo(db, own)
  const patterns = owner.excludeSenders.map(
    (pattern) => new RegExp(pattern, "i")
  )
  const excluded = (sender: string): boolean =>
    patterns.some((pattern) => pattern.test(sender))
  const entries = storedEntries(db)

  const shaOf = new Map<string, string[]>()
  for (const row of db
    .prepare(
      `SELECT DISTINCT e.source, e.mailbox_id, e.source_ref, d.sha256 FROM catch_up_entries e
       CROSS JOIN documents d ON d.source_ref = e.source_ref AND d.source = e.source
       CROSS JOIN mail_message_mailboxes m ON m.sha256 = d.sha256 AND m.mailbox_id = e.mailbox_id
       WHERE d.mime = 'message/rfc822'`
    )
    .all()) {
    const key = JSON.stringify([
      row["source"],
      row["mailbox_id"],
      row["source_ref"],
    ])
    const known = shaOf.get(key)
    if (known === undefined) shaOf.set(key, [String(row["sha256"])])
    else known.push(String(row["sha256"]))
  }
  const inInbox = [...new Set([...shaOf.values()].flat())]
  const inbox = db
    .prepare(
      `SELECT ${COLUMNS} FROM json_each(?) w
       CROSS JOIN document_text t ON t.sha256 = w.value
       JOIN documents d ON d.sha256 = t.sha256
       LEFT JOIN mail_message_facts f ON f.sha256 = t.sha256`
    )
    .all(JSON.stringify(inInbox))
  const threadOf = (row: Row): string => {
    const threadId = text(row["thread_id"])
    return threadId === null
      ? String(row["sha256"])
      : threadKey(String(row["source"]), threadId)
  }
  const threadIds = new Set([
    ...inbox.flatMap((row) => text(row["thread_id"]) ?? []),
    ...entries.flatMap(({ threadId }) => threadId ?? []),
  ])
  const others = db
    .prepare(
      `SELECT ${COLUMNS} FROM json_each(?) w
       CROSS JOIN document_text t ON t.thread_id = w.value
       JOIN documents d ON d.sha256 = t.sha256
       LEFT JOIN mail_message_facts f ON f.sha256 = t.sha256
       WHERE d.mime = 'message/rfc822'
         AND t.sha256 NOT IN (SELECT value FROM json_each(?))`
    )
    .all(JSON.stringify([...threadIds]), JSON.stringify(inInbox))

  const read = mailReader(
    db,
    [...inbox, ...others].map((row) => String(row["sha256"])),
    own,
    written,
    excluded
  )
  const mails = new Map(
    inbox.map((row) => [
      String(row["sha256"]),
      { mail: read(row), thread: threadOf(row) },
    ])
  )
  const elsewhere = new Map<string, Mail[]>()
  for (const row of others) {
    const thread = threadOf(row)
    const known = elsewhere.get(thread)
    if (known === undefined) elsewhere.set(thread, [read(row)])
    else known.push(read(row))
  }

  const clashing = clashes(entries)
  const ids = new Map<string, number>()
  const idKey = ({ source, mailbox, id }: StoredEntry): string =>
    JSON.stringify([source, mailbox, id])
  for (const entry of entries)
    ids.set(idKey(entry), (ids.get(idKey(entry)) ?? 0) + 1)
  const messages = entries.map((entry): InboxMessage => {
    const key = refKey(entry)
    const [sha256, second] = shaOf.get(key) ?? []
    const found = sha256 === undefined ? undefined : mails.get(sha256)
    const mail = found?.mail
    return {
      ...entry,
      sender: entry.sender === "" ? (mail?.sender ?? "") : entry.sender,
      thread:
        found?.thread ??
        (entry.threadId === null
          ? `${key}\0${String(entry.seq)}`
          : threadKey(entry.source, entry.threadId)),
      mail,
      unclear:
        second !== undefined ||
        clashing.has(key) ||
        (mail !== undefined && differs(entry, mail)),
      stuck: entry.id === null || (ids.get(idKey(entry)) ?? 0) > 1,
    }
  })
  return {
    messages,
    elsewhere,
    own,
    written,
    marked: markedSenders(db),
    owed: new Set(
      owedThreads(db, now).map(({ key }) => threadKey(key.source, key.threadId))
    ),
    due: dueThreads(db, now),
  }
}
