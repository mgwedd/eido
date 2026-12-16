import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { CoreApiCollection, CoreApiConversationList } from "@eido/schemas"
import { writeQueueFor } from "../db/write-queue"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"

// Collections of documents (#1304): named sets the owner groups documents in, over the tables of
// index schema v20. Membership is live and never deletes anything: removing a document sets
// `removed_at`, adding it again clears it, and documents stay immutable. Archiving hides a
// collection from the list and takes no new Ask question on its threads, which stay readable.

/** The most documents one membership request names (the request schema's limit). */
export const MAX_MEMBERS_PER_REQUEST = 200
/** The most collections `GET /collections` returns (the list schema's limit). */
export const COLLECTION_LIST_LIMIT = 200
export const DEFAULT_CONVERSATION_LIMIT = 50
export const MAX_CONVERSATION_LIMIT = 100

export type CollectionDeps = {
  /** The data plane database, which holds the collection tables. */
  db: DatabaseSync
  /** Injected clock; stamps creation, archiving and removal. */
  now?: () => Date
}

const clock = (deps: CollectionDeps): string =>
  (deps.now ?? ((): Date => new Date()))().toISOString()

/** `work` in its own transaction, on the connection's write queue. */
function transaction<T>(db: DatabaseSync, work: () => T): Promise<T> {
  return writeQueueFor(db).run(() => {
    db.exec("BEGIN IMMEDIATE")
    try {
      const result = work()
      db.exec("COMMIT")
      return result
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  })
}

/** Live members: not removed from the collection, and the document itself still current. */
const COLLECTION_COLUMNS = `c.id, c.name, c.created_at,
  (SELECT COUNT(*) FROM collection_members m JOIN documents d ON d.sha256 = m.sha256
   WHERE m.collection_id = c.id AND m.removed_at IS NULL AND ${LIVE_DOCUMENT_PREDICATE}) AS document_count`

function toCollection(row: Record<string, unknown>): CoreApiCollection {
  return {
    id: String(row["id"]),
    name: String(row["name"]),
    documentCount: Number(row["document_count"]),
    createdAt: String(row["created_at"]),
  }
}

/** One collection, archived or not, or null when there is none with this id. */
export function getCollection(
  db: DatabaseSync,
  id: string
): CoreApiCollection | null {
  const row = db
    .prepare(`SELECT ${COLLECTION_COLUMNS} FROM collections c WHERE c.id = ?`)
    .get(id)
  return row === undefined ? null : toCollection(row)
}

/** True when the collection exists and is archived: its threads stay readable but take no new question. */
export function isCollectionArchived(db: DatabaseSync, id: string): boolean {
  return (
    db
      .prepare(
        "SELECT 1 FROM collections WHERE id = ? AND archived_at IS NOT NULL"
      )
      .get(id) !== undefined
  )
}

/** Every collection that is not archived, oldest first. */
export function listCollections(db: DatabaseSync): CoreApiCollection[] {
  return db
    .prepare(
      `SELECT ${COLLECTION_COLUMNS} FROM collections c
       WHERE c.archived_at IS NULL
       ORDER BY c.created_at, c.rowid
       LIMIT ?`
    )
    .all(COLLECTION_LIST_LIMIT)
    .map(toCollection)
}

export type CollectionWrite =
  | { ok: true; collection: CoreApiCollection }
  | { ok: false; reason: "duplicate_name" | "not_found" }

const nameTaken = (db: DatabaseSync, name: string, exceptId: string): boolean =>
  db
    .prepare("SELECT 1 FROM collections WHERE name = ? AND id <> ?")
    .get(name, exceptId) !== undefined

/** Creates a collection. Names are unique ignoring case. */
export function createCollection(
  deps: CollectionDeps,
  name: string
): Promise<CollectionWrite> {
  const trimmed = name.trim()
  return transaction(deps.db, () => {
    const id = randomUUID()
    if (nameTaken(deps.db, trimmed, id))
      return { ok: false, reason: "duplicate_name" }
    deps.db
      .prepare(
        "INSERT INTO collections (id, name, created_at) VALUES (?, ?, ?)"
      )
      .run(id, trimmed, clock(deps))
    const collection = getCollection(deps.db, id)
    // The row was inserted in this transaction, so it is there.
    if (collection === null) throw new Error("collection missing after insert")
    return { ok: true, collection }
  })
}

/**
 * Renames a collection, archives it (`archived: true`, keeping the first archive time when it
 * already is) or restores it. Archiving never touches members or threads.
 */
export function updateCollection(
  deps: CollectionDeps,
  id: string,
  change: { name?: string; archived?: boolean }
): Promise<CollectionWrite> {
  return transaction(deps.db, () => {
    if (getCollection(deps.db, id) === null)
      return { ok: false, reason: "not_found" }
    if (change.name !== undefined) {
      const name = change.name.trim()
      if (nameTaken(deps.db, name, id))
        return { ok: false, reason: "duplicate_name" }
      deps.db
        .prepare("UPDATE collections SET name = ? WHERE id = ?")
        .run(name, id)
    }
    if (change.archived === true) {
      deps.db
        .prepare(
          "UPDATE collections SET archived_at = ? WHERE id = ? AND archived_at IS NULL"
        )
        .run(clock(deps), id)
    } else if (change.archived === false) {
      deps.db
        .prepare("UPDATE collections SET archived_at = NULL WHERE id = ?")
        .run(id)
    }
    const collection = getCollection(deps.db, id)
    if (collection === null) throw new Error("collection missing after update")
    return { ok: true, collection }
  })
}

export type MembersWrite =
  | { ok: true; collection: CoreApiCollection }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "unknown_documents"; indexes: number[] }

/**
 * Adds documents by hash. A document already in is left alone, and one removed earlier comes
 * back (`removed_at` cleared). A hash with no indexed document refuses the whole request, naming
 * the positions of the unknown ones, so a half-applied add never happens.
 */
export function addMembers(
  deps: CollectionDeps,
  id: string,
  sha256s: readonly string[]
): Promise<MembersWrite> {
  return transaction(deps.db, () => {
    if (getCollection(deps.db, id) === null)
      return { ok: false, reason: "not_found" }
    const exists = deps.db.prepare("SELECT 1 FROM documents WHERE sha256 = ?")
    const unknown: number[] = []
    sha256s.forEach((sha256, index) => {
      if (exists.get(sha256) === undefined) unknown.push(index)
    })
    if (unknown.length > 0)
      return { ok: false, reason: "unknown_documents", indexes: unknown }
    const add = deps.db.prepare(
      `INSERT INTO collection_members (collection_id, sha256, added_at) VALUES (?, ?, ?)
       ON CONFLICT (collection_id, sha256) DO UPDATE SET removed_at = NULL`
    )
    const at = clock(deps)
    for (const sha256 of new Set(sha256s)) add.run(id, sha256, at)
    const collection = getCollection(deps.db, id)
    if (collection === null) throw new Error("collection missing after add")
    return { ok: true, collection }
  })
}

/**
 * Removes documents from the collection by setting `removed_at`; the documents and their bytes
 * stay. A hash that is not a member, or already removed, is left as it is.
 */
export function removeMembers(
  deps: CollectionDeps,
  id: string,
  sha256s: readonly string[]
): Promise<MembersWrite> {
  return transaction(deps.db, () => {
    if (getCollection(deps.db, id) === null)
      return { ok: false, reason: "not_found" }
    const remove = deps.db.prepare(
      `UPDATE collection_members SET removed_at = ?
       WHERE collection_id = ? AND sha256 = ? AND removed_at IS NULL`
    )
    const at = clock(deps)
    for (const sha256 of new Set(sha256s)) remove.run(at, id, sha256)
    const collection = getCollection(deps.db, id)
    if (collection === null) throw new Error("collection missing after remove")
    return { ok: true, collection }
  })
}

const nullableText = (value: unknown): string | null =>
  typeof value === "string" ? value : null

type ConversationItem = CoreApiConversationList["conversations"][number]

const CONVERSATION_COLUMNS = `v.id, v.created_at, v.last_activity_at, v.collection_id, v.title,
         c.archived_at IS NOT NULL AS archived,
         CASE WHEN c.id IS NULL THEN NULL ELSE
           (SELECT COUNT(*) FROM collection_members m JOIN documents d ON d.sha256 = m.sha256
            WHERE m.collection_id = c.id AND m.removed_at IS NULL AND ${LIVE_DOCUMENT_PREDICATE})
         END AS document_count
       FROM conversations v LEFT JOIN collections c ON c.id = v.collection_id`

function conversationItem(row: Record<string, unknown>): ConversationItem {
  return {
    id: String(row["id"]),
    createdAt: String(row["created_at"]),
    lastActivityAt: String(row["last_activity_at"]),
    collectionId: nullableText(row["collection_id"]),
    title: nullableText(row["title"]),
    archived: Number(row["archived"]) === 1,
    documentCount:
      row["document_count"] === null ? null : Number(row["document_count"]),
  }
}

/** One Ask thread as the list shows it, or null when there is none with that id. */
export function getConversationItem(
  db: DatabaseSync,
  id: string
): ConversationItem | null {
  const row = db
    .prepare(`SELECT ${CONVERSATION_COLUMNS} WHERE v.id = ?`)
    .get(id)
  return row === undefined ? null : conversationItem(row)
}

/**
 * Ask threads, most recently active first, each with the collection it is bound to (null: every
 * document), whether that collection is archived, how many live documents it holds (null on an
 * unbound thread) and the thread's title (null: untitled).
 */
export function listConversations(
  db: DatabaseSync,
  limit: number,
  offset: number
): CoreApiConversationList {
  const rows = db
    .prepare(
      `SELECT ${CONVERSATION_COLUMNS}
       ORDER BY v.last_activity_at DESC, v.id
       LIMIT ? OFFSET ?`
    )
    .all(limit + 1, offset)
  return {
    conversations: rows.slice(0, limit).map(conversationItem),
    nextOffset: rows.length > limit ? offset + limit : null,
  }
}
