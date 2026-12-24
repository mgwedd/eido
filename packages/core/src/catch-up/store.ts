import type { DatabaseSync } from "node:sqlite"
import { validateMailSortChange } from "@eido/schemas"
import type { MailSortChange } from "@eido/schemas"
import { writeQueueFor } from "../db/write-queue"
import { isCategory } from "./types"
import type {
  CatchUpAccount,
  CatchUpSource,
  Category,
  FiledEntry,
  InboxEntry,
  InboxListing,
  OwnMailboxes,
} from "./types"

// What the catch-up keeps in eido-data.db (index/schema.ts, v28).

type Account = Pick<CatchUpAccount, "source" | "id">
type Row = Record<string, unknown>
const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null

/** Runs `work` in one transaction, after every write queued before it. */
function write(db: DatabaseSync, work: () => void): Promise<void> {
  return writeQueueFor(db).run(() => {
    db.exec("BEGIN IMMEDIATE")
    try {
      work()
      db.exec("COMMIT")
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  })
}

/** Replaces what is known of the account's inbox. */
export function storeInbox(
  db: DatabaseSync,
  { source, id }: Account,
  listing: InboxListing,
  readAt: Date
): Promise<void> {
  return write(db, () => {
    db.prepare(
      "DELETE FROM catch_up_entries WHERE source = ? AND mailbox_id = ?"
    ).run(source, id)
    const insert = db.prepare(
      `INSERT INTO catch_up_entries
         (source, mailbox_id, seq, entry_id, source_ref, thread_id, sender, date, unread, starred)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    for (const entry of listing.entries)
      insert.run(
        source,
        id,
        entry.seq,
        entry.id,
        entry.ref,
        entry.threadId,
        entry.sender,
        entry.date,
        entry.unread ? 1 : 0,
        entry.starred ? 1 : 0
      )
    db.prepare(
      `INSERT INTO catch_up_reads (source, mailbox_id, uid_validity, read_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (source, mailbox_id) DO UPDATE SET
         uid_validity = excluded.uid_validity, read_at = excluded.read_at`
    ).run(source, id, listing.uidValidity, readAt.toISOString())
  })
}

/** Replaces what is known of the account's own labels and folders. */
export function storeOwnMailboxes(
  db: DatabaseSync,
  { source, id }: Account,
  own: OwnMailboxes
): Promise<void> {
  return write(db, () => {
    for (const table of ["catch_up_labels", "catch_up_filed"])
      db.prepare(
        `DELETE FROM ${table} WHERE source = ? AND mailbox_id = ?`
      ).run(source, id)
    const name = db.prepare(
      "INSERT OR IGNORE INTO catch_up_labels (source, mailbox_id, kind, name) VALUES (?, ?, ?, ?)"
    )
    for (const label of own.names) name.run(source, id, label.kind, label.name)
    const filed = db.prepare(
      `INSERT OR IGNORE INTO catch_up_filed (source, mailbox_id, kind, name, entry_id, sender)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    for (const entry of own.filed)
      filed.run(source, id, entry.kind, entry.name, entry.id, entry.sender)
  })
}

export interface StoredEntry extends InboxEntry {
  source: CatchUpSource
  mailbox: string
}

const sourceOf = (value: unknown): CatchUpSource =>
  value === "gmail" ? "gmail" : "proton"

export function storedEntries(db: DatabaseSync): StoredEntry[] {
  return db
    .prepare("SELECT * FROM catch_up_entries ORDER BY source, mailbox_id, seq")
    .all()
    .map((row) => ({
      source: sourceOf(row["source"]),
      mailbox: String(row["mailbox_id"]),
      seq: Number(row["seq"]),
      id: text(row["entry_id"]),
      ref: String(row["source_ref"]),
      threadId: text(row["thread_id"]),
      sender: String(row["sender"]),
      date: text(row["date"]),
      unread: row["unread"] === 1,
      starred: row["starred"] === 1,
    }))
}

export interface InboxRead {
  source: CatchUpSource
  mailbox: string
  uidValidity: string | null
  readAt: string
}

export const inboxReads = (db: DatabaseSync): InboxRead[] =>
  db
    .prepare("SELECT * FROM catch_up_reads ORDER BY source, mailbox_id")
    .all()
    .map((row) => ({
      source: sourceOf(row["source"]),
      mailbox: String(row["mailbox_id"]),
      uidValidity: text(row["uid_validity"]),
      readAt: String(row["read_at"]),
    }))

export const filedEntries = (db: DatabaseSync): FiledEntry[] =>
  db
    .prepare(
      "SELECT kind, name, source, mailbox_id, entry_id, sender FROM catch_up_filed"
    )
    .all()
    .map((row) => ({
      kind: row["kind"] === "folder" ? "folder" : "label",
      name: String(row["name"]),
      // Ids are one mailbox's own.
      id: JSON.stringify([row["source"], row["mailbox_id"], row["entry_id"]]),
      sender: String(row["sender"]),
    }))

/** The senders of the account's filed messages, by message id. */
export const filedSenders = (
  db: DatabaseSync,
  { source, id }: Account
): Map<string, string> =>
  new Map(
    db
      .prepare(
        "SELECT entry_id, sender FROM catch_up_filed WHERE source = ? AND mailbox_id = ?"
      )
      .all(source, id)
      .map((row) => [String(row["entry_id"]), String(row["sender"])])
  )

/** The names of every label and folder the accounts have, each once whatever its case. */
export function ownLabelNames(db: DatabaseSync): string[] {
  const names = new Map<string, string>()
  for (const row of db
    .prepare("SELECT name FROM catch_up_labels ORDER BY name")
    .all()) {
    const name = String(row["name"])
    if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name)
  }
  return [...names.values()]
}

export interface GroupEdit {
  name?: string
  on?: boolean
  change?: MailSortChange
}

export interface OwnerEdits {
  groups: ReadonlyMap<string, GroupEdit>
  /** The group each sender was put in; null keeps its mail in the inbox. */
  senders: ReadonlyMap<string, string | null>
}

function changeOf(value: unknown): MailSortChange | undefined {
  if (typeof value !== "string") return undefined
  const checked = validateMailSortChange(JSON.parse(value))
  return checked.ok ? checked.value : undefined
}

export function ownerEdits(db: DatabaseSync): OwnerEdits {
  const groups = db.prepare("SELECT * FROM catch_up_groups").all()
  const senders = db
    .prepare("SELECT address, group_id FROM catch_up_senders")
    .all()
  return {
    groups: new Map(
      groups.map((row) => {
        const name = text(row["name"])
        const change = changeOf(row["change_json"])
        return [
          String(row["id"]),
          {
            ...(name === null ? {} : { name }),
            ...(row["is_on"] === null ? {} : { on: row["is_on"] === 1 }),
            ...(change === undefined ? {} : { change }),
          },
        ]
      })
    ),
    senders: new Map(
      senders.map((row) => [String(row["address"]), text(row["group_id"])])
    ),
  }
}

/** Stores what the owner changed of a group; what they left out stays as it was. */
export const saveGroupEdit = (
  db: DatabaseSync,
  id: string,
  { name, on, change }: GroupEdit
): Promise<void> =>
  write(db, () => {
    db.prepare(
      `INSERT INTO catch_up_groups (id, name, is_on, change_json) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = COALESCE(excluded.name, name),
         is_on = COALESCE(excluded.is_on, is_on),
         change_json = COALESCE(excluded.change_json, change_json)`
    ).run(
      id,
      name ?? null,
      on === undefined ? null : on ? 1 : 0,
      change === undefined ? null : JSON.stringify(change)
    )
  })

export const saveSenderEdit = (
  db: DatabaseSync,
  address: string,
  group: string | null,
  now: Date
): Promise<void> =>
  write(db, () => {
    db.prepare(
      "INSERT OR REPLACE INTO catch_up_senders (address, group_id, set_at) VALUES (?, ?, ?)"
    ).run(address, group, now.toISOString())
  })

export interface Guess {
  /** The prompt and the model that answered. */
  version: string
  /** Null when it was not sure. */
  category: Category | null
}

/** The local model's last answer about each sender. */
export const storedGuesses = (db: DatabaseSync): Map<string, Guess> =>
  new Map(
    db
      .prepare("SELECT address, version, category FROM catch_up_guesses")
      .all()
      .map((row) => {
        const category = row["category"]
        return [
          String(row["address"]),
          {
            version: String(row["version"]),
            category: isCategory(category) ? category : null,
          },
        ]
      })
  )

export const saveGuess = (
  db: DatabaseSync,
  address: string,
  { version, category }: Guess
): Promise<void> =>
  write(db, () => {
    db.prepare(
      "INSERT OR REPLACE INTO catch_up_guesses (address, version, category) VALUES (?, ?, ?)"
    ).run(address, version, category)
  })

export interface Batch {
  intentId: string
  source: CatchUpSource
  mailbox: string
  /** The intent's args, to find the same proposal again. */
  args: string
  proposedAt: string
  /** The gate's state when it was last asked. */
  state: string
  seen: string | null
  endedAt: string | null
}

const batchOf = (row: Row): Batch => ({
  intentId: String(row["intent_id"]),
  source: sourceOf(row["source"]),
  mailbox: String(row["mailbox_id"]),
  args: String(row["args_json"]),
  proposedAt: String(row["proposed_at"]),
  state: String(row["state"]),
  seen: text(row["seen"]),
  endedAt: text(row["ended_at"]),
})

/** Every batch still kept, newest first. */
export const batches = (db: DatabaseSync): Batch[] =>
  db
    .prepare(
      "SELECT * FROM catch_up_batches ORDER BY proposed_at DESC, intent_id DESC"
    )
    .all()
    .map(batchOf)

export const saveBatch = (db: DatabaseSync, batch: Batch): Promise<void> =>
  write(db, () => {
    db.prepare(
      `INSERT OR REPLACE INTO catch_up_batches
         (intent_id, source, mailbox_id, args_json, proposed_at, state, seen, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      batch.intentId,
      batch.source,
      batch.mailbox,
      batch.args,
      batch.proposedAt,
      batch.state,
      batch.seen,
      batch.endedAt
    )
  })

export const dropBatch = (db: DatabaseSync, intentId: string): Promise<void> =>
  write(db, () => {
    db.prepare("DELETE FROM catch_up_batches WHERE intent_id = ?").run(intentId)
  })
