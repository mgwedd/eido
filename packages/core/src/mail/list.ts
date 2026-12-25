import type { DatabaseSync } from "node:sqlite"
import type { CoreApiMailList, CoreApiMailSender } from "@eido/schemas"
import { addDays, localParts } from "../brief/local-time"
import { ownerAddresses } from "../connectors/mail/sent"
import { personSender } from "../obligations/replies"
import type { MailHeaders } from "../obligations/replies"
import { looksLikePerson } from "../obligations/texts"
import { chatOf, isConversation, textTarget } from "../prepared/conversation"
import { preparedState } from "../prepared/state"
import { owedThreads } from "../prepared/thread"
import type { OwedThread } from "../prepared/thread"
import { clearedReader } from "../texts/clear"
import { archiveBatches, archiveIdsHash } from "./archive"
import {
  defaultConditions,
  filterConditions,
  IS_MESSAGE,
  UNREAD,
} from "./filter"
import type { Conditions, MailFilter } from "./filter"
import { markedSenders, senderKey } from "./marks"
import { messageReader, placeOf, readThreads, shortAddress } from "./threads"
import type { MailThread, MessageReader, Place, ThreadMessage } from "./threads"

// The groups of the Mail page (#1425). Every rule here is about one thread, read from what is
// indexed; no model is asked. A thread is in one group only, the first that fits.

/** The newest matching messages the people and sender groups are made from. */
export const MAX_MATCHES = 500
const MAX_ROWS = 200
/** Open obligations due from this long ago to this far ahead are deadlines. */
const DUE_BEFORE_DAYS = 14
const DUE_AHEAD_DAYS = 60
const MAX_ACTION = 1000

/** Who the owner is in mail: the replies configuration of core. */
export interface MailOwner {
  addresses: readonly string[]
  /** Patterns for senders who never count as people. */
  excludeSenders: readonly string[]
}

type NeedsReply = CoreApiMailList["needsReply"][number]
type Deadline = CoreApiMailList["deadlines"][number]

export interface MailListing {
  list: CoreApiMailList
  /** The stored obligation thread of each needs-reply row, in order: what a draft is stored by. */
  replyKeys: string[]
}

const ALL = "document_text t"
/** Read by date, so that a list stops at its last row instead of sorting all that matches. */
const BY_DATE = `${ALL} INDEXED BY document_text_by_date`

/** The messages these conditions select, newest first. */
function matches(
  db: DatabaseSync,
  from: string,
  conditions: readonly Conditions[],
  limit: number
): (Place & { unread: number | null })[] {
  return db
    .prepare(
      `SELECT t.sha256, d.source, d.entity_id, t.thread_id, ${UNREAD} AS unread
       FROM ${from} CROSS JOIN documents d ON d.sha256 = t.sha256
       WHERE ${[...conditions.map(({ sql }) => sql), IS_MESSAGE].join("\n AND ")}
       ORDER BY t.occurred_at DESC, t.sha256 DESC LIMIT ?`
    )
    .all(...conditions.flatMap(({ values }) => values), limit)
    .map((row) => ({
      ...placeOf(row),
      unread: typeof row["unread"] === "number" ? row["unread"] : null,
    }))
}

interface DueRow {
  id: number
  action: string
  dueAt: string
  place: Place
  mail: boolean
}

/** The open obligations due around now that are not a reply, soonest first, on their message. */
function dueRows(db: DatabaseSync, today: string): DueRow[] {
  const parent = db.prepare(
    `SELECT d.sha256, d.source, d.entity_id, t.thread_id
     FROM documents d JOIN document_text t ON t.sha256 = d.sha256
     WHERE d.source = ? AND d.source_ref = ?`
  )
  return db
    .prepare(
      `SELECT o.id, o.action, o.due_at, d.sha256, d.source, d.entity_id, d.mime,
         t.thread_id, t.attachment_of
       FROM obligations o JOIN documents d ON d.sha256 = o.doc_id
       JOIN document_text t ON t.sha256 = d.sha256
       WHERE o.status = 'open' AND o.direction IS NULL AND o.due_at >= ? AND o.due_at < ?
       ORDER BY o.due_at, o.id`
    )
    .all(
      addDays(today, -DUE_BEFORE_DAYS),
      // The day after the last one, so a stored time on the last day still counts.
      addDays(today, DUE_AHEAD_DAYS + 1)
    )
    .map((row) => {
      const attachedTo = row["attachment_of"]
      // What an attachment asks for is shown on the mail it came with.
      const message =
        typeof attachedTo === "string"
          ? parent.get(String(row["source"]), attachedTo)
          : undefined
      return {
        id: Number(row["id"]),
        action: String(row["action"]).slice(0, MAX_ACTION),
        dueAt: String(row["due_at"]).slice(0, 10),
        place: placeOf(message ?? row),
        mail: message !== undefined || row["mime"] === "message/rfc822",
      }
    })
}

/** Whether the owner ever wrote to an address, looked up per sender. */
function writtenBy(
  db: DatabaseSync,
  own: ReadonlySet<string>
): (address: string) => boolean {
  const written = db.prepare(
    `SELECT 1 FROM mail_addresses a
     WHERE lower(trim(a.address)) = ? AND a.role IN ('to', 'cc', 'bcc')
       AND EXISTS (SELECT 1 FROM mail_addresses f
         WHERE f.sha256 = a.sha256 AND f.role = 'from'
           AND lower(trim(f.address)) IN (SELECT value FROM json_each(?))) LIMIT 1`
  )
  const owner = JSON.stringify([...own])
  return (address) => written.get(senderKey(address), owner) !== undefined
}

/** Whether a message is from a person, by the rules of the reply passes. */
function personRule(
  db: DatabaseSync,
  own: ReadonlySet<string>,
  owner: MailOwner
): (message: ThreadMessage, kind: MailThread["kind"]) => boolean {
  const addresses = db.prepare(
    "SELECT role, address FROM mail_addresses WHERE sha256 = ? ORDER BY role, position"
  )
  const facts = db.prepare(
    "SELECT list_unsubscribe, auto_submitted, precedence FROM mail_message_facts WHERE sha256 = ?"
  )
  const wrote = writtenBy(db, own)
  const excluded = owner.excludeSenders.map(
    (pattern) => new RegExp(pattern, "i")
  )
  const text = (value: unknown): string | null =>
    typeof value === "string" ? value : null
  return ({ sha256, sender }, kind) => {
    if (sender === null || excluded.some((pattern) => pattern.test(sender)))
      return false
    if (kind === "text") return looksLikePerson(sender)
    const fact = facts.get(sha256)
    const flag = fact?.["list_unsubscribe"]
    const headers: MailHeaders = {
      addresses: addresses.all(sha256).map((row) => ({
        role: String(row["role"]),
        address: String(row["address"]),
      })),
      listUnsubscribe: typeof flag === "number" ? flag === 1 : null,
      autoSubmitted: text(fact?.["auto_submitted"]),
      precedence: text(fact?.["precedence"]),
    }
    const written = new Set(wrote(sender) ? [senderKey(sender)] : [])
    return personSender(headers, own, written) !== null
  }
}

function accountsOf(db: DatabaseSync): CoreApiMailList["accounts"] {
  const sourceOf = db.prepare(
    `SELECT d.source, EXISTS (SELECT 1 FROM mail_inbox_reads r
       WHERE r.source = d.source AND r.mailbox_id = m.mailbox_id) AS known
     FROM mail_message_mailboxes m CROSS JOIN documents d ON d.sha256 = m.sha256
     WHERE m.mailbox_id = ? LIMIT 1`
  )
  return db
    .prepare(
      "SELECT DISTINCT mailbox_id FROM mail_message_mailboxes ORDER BY mailbox_id LIMIT 50"
    )
    .all()
    .flatMap(({ mailbox_id: mailbox }) => {
      const id = String(mailbox)
      const row = sourceOf.get(id)
      const source = row?.["source"]
      return source === "gmail" || source === "proton"
        ? [{ id, label: id, source, unreadKnown: row?.["known"] === 1 }]
        : []
    })
}

const exists = (db: DatabaseSync, query: string): boolean =>
  db.prepare(`SELECT EXISTS (${query}) AS found`).get()?.["found"] === 1

/** The threads among these places that hold a message the owner's filters select. */
function selected(
  db: DatabaseSync,
  conditions: readonly Conditions[],
  places: readonly Place[]
): ReadonlySet<string> {
  if (conditions.length === 0) return new Set(places.map(({ ref }) => ref))
  if (places.length === 0) return new Set()
  const within: Conditions = {
    sql: `(t.thread_id IN (SELECT value FROM json_each(?))
      OR t.sha256 IN (SELECT value FROM json_each(?)))`,
    values: [
      JSON.stringify(places.flatMap(({ key }) => key?.threadId ?? [])),
      JSON.stringify(places.map(({ sha256 }) => sha256)),
    ],
  }
  return new Set(
    matches(db, ALL, [within, ...conditions], -1).map(({ ref }) => ref)
  )
}

/** The mail of a list by sender, newest first: whole threads, so none is in two rows. */
class SenderGroups {
  readonly #rows = new Map<string, CoreApiMailSender>()
  readonly #read: MessageReader

  constructor(read: MessageReader) {
    this.#read = read
  }

  add(
    thread: MailThread,
    from: ThreadMessage,
    own: boolean,
    unread: readonly (number | null)[]
  ): void {
    const party = this.#read.party(from)
    // Mail that names no sender still has to be found; it cannot be marked or archived.
    const address = party.address ?? "unknown"
    const id = `${String(own)}\0${senderKey(address)}`
    const known = unread.every((state) => state !== null)
    const count = unread.filter((state) => state === 1).length
    const row = this.#rows.get(id)
    if (row !== undefined) {
      row.messages += unread.length
      row.unread = known && row.unread !== null ? row.unread + count : null
      row.name ??= party.name
      return
    }
    this.#rows.set(id, {
      kind: thread.kind,
      name: party.name,
      address,
      own,
      messages: unread.length,
      unread: known ? count : null,
      newest: {
        documentId: from.sha256,
        date: from.date,
        subject: this.#read.headline(from.sha256, thread.kind),
        account: this.#read.account(from.sha256),
      },
      archivable: 0,
      archive: null,
    })
  }

  list(db: DatabaseSync): CoreApiMailSender[] {
    const rows = [...this.#rows.values()]
    const batches = archiveBatches(
      db,
      rows.filter(({ own }) => !own).map(({ address }) => address)
    )
    for (const row of rows) {
      const batch = batches.get(senderKey(row.address))
      if (row.own || batch === undefined) continue
      row.archivable = batch.messages.length + batch.left
      row.archive = {
        messages: batch.messages.length,
        idsHash: archiveIdsHash(batch),
      }
    }
    return rows
  }
}

export function mailList(
  db: DatabaseSync,
  filter: MailFilter,
  owner: MailOwner,
  now: Date,
  timezone: string
): MailListing {
  const own = ownerAddresses(db, owner.addresses)
  const marked = markedSenders(db)
  const asked = filterConditions(db, filter)
  const read = messageReader(db, filter.account)
  const isPerson = personRule(db, own, owner)

  const found = matches(
    db,
    BY_DATE,
    [...asked, ...defaultConditions(filter)],
    MAX_MATCHES + 1
  )
  const listed = found.slice(0, MAX_MATCHES)
  const owed = owedThreads(db, now)
  const due = dueRows(db, localParts(now, timezone).date)
  const owedPlaces = owed.map(({ ref, key, anchorSha256 }): Place => ({
    ref,
    key,
    sha256: anchorSha256,
  }))
  const chosen = selected(db, asked, [
    ...owedPlaces,
    ...due.map(({ place }) => place),
  ])
  const threads = readThreads(
    db,
    [...listed, ...owedPlaces, ...due.map(({ place }) => place)],
    own
  )

  const placed = new Set(owed.map(({ ref }) => ref))
  const dueOf = new Map<string, DueRow>()
  for (const row of due)
    if (!dueOf.has(row.place.ref)) dueOf.set(row.place.ref, row)

  const needsReply: NeedsReply[] = []
  const replyKeys: string[] = []
  for (const thread of owed) {
    const info = threads.get(thread.ref)
    if (info === undefined || !chosen.has(thread.ref)) continue
    if (needsReply.length === MAX_ROWS) break
    needsReply.push({
      row: read.row(info),
      ...owedFacts(db, thread),
      deadline: dueOf.get(thread.ref)?.dueAt ?? null,
      live: null,
    })
    replyKeys.push(storedThreadKey(db, thread))
  }

  // The matches of each thread, newest first.
  const byThread = new Map<string, typeof listed>()
  const isCleared = clearedReader(db)
  for (const match of listed) {
    const { key } = match
    if (!filter.search && key !== null && isConversation(key))
      if (isCleared(chatOf(key))) continue
    const group = byThread.get(match.ref)
    if (group === undefined) byThread.set(match.ref, [match])
    else group.push(match)
  }

  const isMarked = (message: ThreadMessage): boolean =>
    message.sender !== null && marked.has(senderKey(message.sender))
  const people: CoreApiMailList["people"] = []
  for (const ref of byThread.keys()) {
    const info = threads.get(ref)
    if (info === undefined || placed.has(ref)) continue
    if (info.newest.own || isMarked(info.newest)) continue
    if (info.left && !filter.search) continue
    if (!isPerson(info.newest, info.kind)) continue
    placed.add(ref)
    people.push(read.row(info))
  }
  people.sort((a, b) => {
    const [first, second] = [a.date ?? "", b.date ?? ""]
    return first < second ? 1 : first > second ? -1 : 0
  })

  const deadlines: Deadline[] = []
  for (const { id, action, dueAt, place, mail } of due) {
    const info = threads.get(place.ref)
    if (!mail || info === undefined || placed.has(place.ref)) continue
    if (!chosen.has(place.ref) || deadlines.length === MAX_ROWS) continue
    placed.add(place.ref)
    deadlines.push({ row: read.row(info), obligationId: id, action, dueAt })
  }

  const message = messageFacts(db, own)
  const others = new SenderGroups(read)
  const notImportant = new SenderGroups(read)
  for (const [ref, group] of byThread) {
    const info = threads.get(ref)
    if (info === undefined || placed.has(ref)) continue
    const all = group.map((match) => ({
      ...message(match.sha256, info),
      unread: match.unread,
    }))
    const received = all.filter((match) => !match.own)
    const newest = received[0] ?? all[0]
    // Mail the owner sent is not waiting for anything, so only a search or a day lists it.
    if (newest === undefined || (newest.own && !filter.search)) continue
    const into = !newest.own && isMarked(newest) ? notImportant : others
    into.add(
      info,
      newest,
      newest.own,
      (newest.own ? all : received).map(({ unread }) => unread)
    )
  }
  const otherRows = others.list(db)
  return {
    list: {
      accounts: accountsOf(db),
      hasTexts: exists(db, "SELECT 1 FROM message_facts"),
      hasAttachments:
        exists(
          db,
          "SELECT 1 FROM document_text WHERE attachment_of IS NOT NULL"
        ) ||
        exists(
          db,
          "SELECT 1 FROM message_facts WHERE attachments_json <> '[]'"
        ),
      since: filter.since,
      truncated: found.length > MAX_MATCHES,
      needsReply,
      people,
      deadlines,
      others: otherRows,
      totals: {
        messages: otherRows.reduce((sum, { messages }) => sum + messages, 0),
        senders: otherRows.length,
      },
      notImportant: notImportant.list(db),
    },
    replyKeys,
  }
}

/** What a needs-reply row says of its obligations and its prepared drafts. */
function owedFacts(
  db: DatabaseSync,
  thread: OwedThread
): Pick<
  NeedsReply,
  | "obligationId"
  | "obligationIds"
  | "preparation"
  | "outOfDate"
  | "drafts"
  | "copyOnly"
> {
  const [obligationId = 0] = thread.obligationIds
  const { state, preparation } = preparedState(db, thread)
  return {
    obligationId,
    obligationIds: thread.obligationIds.slice(0, MAX_ROWS),
    preparation: state,
    outOfDate: preparation?.outOfDate ?? false,
    drafts: preparation?.options.length ?? 0,
    copyOnly: isConversation(thread.key)
      ? (textTarget(db, thread).copyOnly ?? null)
      : null,
  }
}

/** The thread key a reply to this thread is stored under: the one on its newest obligation. */
const storedThreadKey = (db: DatabaseSync, thread: OwedThread): string =>
  String(
    db
      .prepare("SELECT thread_id FROM obligations WHERE id = ?")
      .get(thread.obligationIds[0] ?? 0)?.["thread_id"] ?? ""
  )

/** Reads who wrote one matched message, and when. */
function messageFacts(
  db: DatabaseSync,
  own: ReadonlySet<string>
): (sha256: string, thread: MailThread) => ThreadMessage {
  const mail = db.prepare(
    `SELECT t.occurred_at, (SELECT address FROM mail_addresses a
       WHERE a.sha256 = t.sha256 AND a.role = 'from' ORDER BY a.position LIMIT 1) AS sender
     FROM document_text t WHERE t.sha256 = ?`
  )
  const text = db.prepare(
    `SELECT t.occurred_at, f.sender, f.from_me, f.chat FROM message_facts f
     JOIN document_text t ON t.sha256 = f.sha256 WHERE f.sha256 = ?`
  )
  return (sha256, { kind }) => {
    const row = (kind === "mail" ? mail : text).get(sha256)
    const date =
      typeof row?.["occurred_at"] === "string" ? row["occurred_at"] : null
    const stated = typeof row?.["sender"] === "string" ? row["sender"] : null
    if (kind === "mail")
      return {
        sha256,
        date,
        sender: stated,
        own: stated !== null && own.has(senderKey(stated)),
      }
    // The owner's own text belongs to its conversation, which names the other person.
    const chat = String(row?.["chat"])
    const sender = stated ?? shortAddress(chat.split(";-;")[1] ?? chat)
    return { sha256, date, sender, own: false }
  }
}
