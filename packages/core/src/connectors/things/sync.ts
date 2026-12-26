import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { getCursor, ingestBatch } from "../../index/index"
import type { DocumentHeadChange, IndexedDocument } from "../../index/index"
import { writeQueueFor } from "../../db/write-queue"
import { insertObligation } from "../../ledger/store"
import type { ObligationStatus } from "../../ledger/types"
import type { IngestEntities } from "../ingest-entity"
import { EntityRequiredError } from "../ingest-entity"
import { GateRequestError } from "@eido/gate"
import type { ThingsClient } from "@eido/gate"
import type { GateThingsTodoItem } from "@eido/schemas"

export const THINGS_CONNECTOR = "things"
export const THINGS_STREAM = "todos"
export const THINGS_MIME = "application/x-eido-things-todo"

/** The Things lists a sync reads: every open to-do is in at least one of them. */
export const THINGS_SYNC_LISTS = [
  "Inbox",
  "Today",
  "Anytime",
  "Upcoming",
  "Someday",
] as const

/** Where Things keeps a deleted to-do until the Trash is emptied; asked by id, it still reads open there. */
const THINGS_TRASH = "Trash"

/** The source reference a to-do's documents are stored under. */
export const thingsTodoRef = (id: string): string =>
  `things:///show?id=${encodeURIComponent(id)}`

/** The most to-dos one run asks Things for by id, after they left every list. */
export const THINGS_LOOKUPS_PER_RUN = 10
/**
 * How long until a to-do that is in no list but still open in Things is asked for again: one in a
 * Someday project, for example.
 */
export const THINGS_LOOKUP_AGAIN_MS = 24 * 60 * 60_000
/**
 * How long until a to-do whose lookup failed, or that Things did not find, is asked for again. The
 * read script answers "not found" for some failures too, so a to-do is let go of only when a second
 * lookup does not find it either.
 */
export const THINGS_LOOKUP_RETRY_MS = 60 * 60_000

export interface ThingsSyncOptions {
  db: DatabaseSync
  client: ThingsClient
  entities: IngestEntities
  now?: () => number
}

export interface ThingsSyncResult {
  itemsFetched: number
  itemsIngested: number
  obligationsCreated: number
  /** To-dos cancelled or deleted in Things after they left every list, so eido let go of them. */
  itemsRetired: number
  /** Things did not answer for a to-do that is in no list; it is asked for again in an hour. */
  lookupFailed: boolean
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex")
}

function todoDigest(item: GateThingsTodoItem): string {
  return sha256(
    JSON.stringify({
      id: item.id,
      name: item.name,
      notes: item.notes,
      status: item.status,
      dueDate: item.dueDate,
      area: item.area,
      tags: item.tags,
      mod: item.modificationDate,
    })
  )
}

/**
 * Record the status and due date of every fetched to-do version that is indexed, so the proposal
 * path can list the open ones. Versions indexed before the facts table existed are filled in here
 * too, without re-ingesting them.
 */
function recordTodoFacts(db: DatabaseSync, items: GateThingsTodoItem[]): void {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO things_todo_facts (sha256, todo_id, status, due_date)
     SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM documents WHERE sha256 = ?)`
  )
  for (const item of items) {
    const digest = todoDigest(item)
    insert.run(digest, item.id, item.status, item.dueDate, digest)
  }
}

/**
 * Keep each to-do as Things gave it, and mark the ones that left Things. The document holds only the
 * fields its digest covers, so a to-do moved to another project or day is told from here. A to-do
 * that is as it was is not written, so it does not count as changed.
 */
function recordTodosNow(
  db: DatabaseSync,
  items: readonly GateThingsTodoItem[],
  gone: readonly string[]
): void {
  const put = db.prepare(
    `INSERT INTO things_todo_now (todo_id, item_json) VALUES (?, ?)
     ON CONFLICT (todo_id) DO UPDATE SET item_json = excluded.item_json, gone = 0
     WHERE item_json <> excluded.item_json OR gone = 1`
  )
  for (const item of items) {
    // Written out field by field, so the order they came in is no difference.
    const now: GateThingsTodoItem = {
      id: item.id,
      name: item.name,
      status: item.status,
      notes: item.notes,
      tags: item.tags,
      area: item.area,
      project: item.project,
      dueDate: item.dueDate,
      activationDate: item.activationDate,
      modificationDate: item.modificationDate,
      creationDate: item.creationDate,
    }
    put.run(item.id, JSON.stringify(now))
  }
  const leave = db.prepare(
    "UPDATE things_todo_now SET gone = 1 WHERE todo_id = ? AND gone = 0"
  )
  for (const id of gone) leave.run(id)
}

/**
 * Resolve the obligations that versions of a to-do left open, except those of `currentDocId`, so a
 * changed to-do keeps one and a to-do that is gone keeps none. Each version is its own document and
 * an obligation keeps its source document, so the previous obligation is closed and the new version
 * gets its own. Returns how many obligations of any status those versions have, counted before the
 * closing.
 */
function closeVersions(
  db: DatabaseSync,
  sourceRef: string,
  closeAs: ObligationStatus,
  currentDocId = ""
): Promise<number> {
  return writeQueueFor(db).run(() => {
    const earlier = db
      .prepare(
        `SELECT o.id, o.status FROM obligations o JOIN documents d ON d.sha256 = o.doc_id
         WHERE d.source = ? AND d.source_ref = ? AND o.doc_id != ?`
      )
      .all(THINGS_CONNECTOR, sourceRef, currentDocId)
    const close = db.prepare(
      "UPDATE obligations SET status = ? WHERE id = ? AND status = 'open'"
    )
    for (const row of earlier) {
      if (row["status"] === "open") close.run(closeAs, Number(row["id"]))
    }
    return earlier.length
  })
}

/** What the index holds for each to-do now: its version's digest, or null once retired. */
function indexedHeads(db: DatabaseSync): Map<string, string | null> {
  return new Map(
    db
      .prepare("SELECT source_ref, sha256 FROM document_heads WHERE source = ?")
      .all(THINGS_CONNECTOR)
      .map((row) => [
        String(row["source_ref"]),
        row["sha256"] === null ? null : String(row["sha256"]),
      ])
  )
}

/** The ids of the to-dos whose indexed version is open. */
function openTodoIds(db: DatabaseSync): string[] {
  return db
    .prepare(
      `SELECT f.todo_id FROM document_heads h
       JOIN things_todo_facts f ON f.sha256 = h.sha256
       WHERE h.source = ? AND f.status = 'open' ORDER BY f.todo_id`
    )
    .all(THINGS_CONNECTOR)
    .map((row) => String(row["todo_id"]))
}

/**
 * The cursor: for each open to-do that is in no list, when to ask Things for it by id again, and
 * which of them Things did not find last time. A cursor of the earlier shape (a modification date per
 * to-do) reads as empty: what changed is told from the index.
 */
function readCursor(cursor: string | undefined): {
  nextLookups: Map<string, number>
  missed: Set<string>
} {
  const nextLookups = new Map<string, number>()
  const missed = new Set<string>()
  let parsed: unknown
  try {
    parsed = JSON.parse(cursor ?? "null")
  } catch {
    return { nextLookups, missed }
  }
  if (typeof parsed !== "object" || parsed === null)
    return { nextLookups, missed }
  const lookups: unknown = Reflect.get(parsed, "nextLookups")
  if (typeof lookups === "object" && lookups !== null)
    for (const [id, at] of Object.entries(lookups))
      if (typeof at === "number") nextLookups.set(id, at)
  const ids: unknown = Reflect.get(parsed, "missed")
  if (Array.isArray(ids))
    for (const id of ids) if (typeof id === "string") missed.add(id)
  return { nextLookups, missed }
}

type Lookup =
  | { status: "open" | "missing" | "failed" }
  | { status: "completed"; item: GateThingsTodoItem }
  /** With the to-do itself when it is only canceled: Things still has it. */
  | { status: "gone"; closeAs: ObligationStatus; item?: GateThingsTodoItem }

/** What Things says about one to-do that is in none of the lists. */
async function lookUp(client: ThingsClient, id: string): Promise<Lookup> {
  try {
    const item = await client.getItem(id)
    if (item.status === "open") return { status: "open" }
    if (item.status === "canceled")
      return {
        status: "gone",
        closeAs: "dismissed",
        ...("modificationDate" in item ? { item } : {}),
      }
    // A to-do turned into a project keeps its id, and a project is not indexed.
    return "modificationDate" in item
      ? { status: "completed", item }
      : { status: "gone", closeAs: "done" }
  } catch (error) {
    if (!(error instanceof GateRequestError) || error.status !== 404)
      return { status: "failed" }
    return { status: "missing" }
  }
}

/** The ids of the to-dos in the Trash; none when it cannot be read, and then nothing is let go of. */
async function trashedIds(client: ThingsClient): Promise<Set<string>> {
  try {
    const trashed = await client.listTodos(THINGS_TRASH)
    return new Set(trashed.map(({ id }) => id))
  } catch {
    return new Set()
  }
}

export async function syncThingsTodos({
  db,
  client,
  entities,
  now = Date.now,
}: ThingsSyncOptions): Promise<ThingsSyncResult> {
  const byId = new Map<string, GateThingsTodoItem>()
  // One list that fails fails the run, so a to-do is only called missing after all five were read.
  for (const list of THINGS_SYNC_LISTS) {
    for (const item of await client.listTodos(list)) {
      if (!byId.has(item.id)) byId.set(item.id, item)
    }
  }
  const itemsFetched = byId.size

  // A finished to-do moves to the Logbook, and a deleted one to the Trash: neither is in a list any
  // more, so an open one that left them all is asked for by id.
  const cursor = getCursor(db, THINGS_CONNECTOR, THINGS_STREAM)?.cursor
  const known = readCursor(cursor)
  const lookups = new Map<string, number>()
  const due: string[] = []
  for (const id of openTodoIds(db)) {
    if (byId.has(id)) continue
    const at = known.nextLookups.get(id) ?? 0
    if (at > now()) lookups.set(id, at)
    else due.push(id)
  }
  // Missing once already, and not asked for in this run: still missing once.
  const missed = new Set([...known.missed].filter((id) => lookups.has(id)))
  const gone: { id: string; closeAs: ObligationStatus }[] = []
  const canceled: GateThingsTodoItem[] = []
  const unsettled: { id: string; missing: boolean }[] = []
  let lookupFailed = false
  for (const id of due.slice(0, THINGS_LOOKUPS_PER_RUN)) {
    const found = await lookUp(client, id)
    if (found.status === "completed") byId.set(id, found.item)
    else if (found.status === "gone") {
      gone.push({ id, closeAs: found.closeAs })
      if (found.item !== undefined) canceled.push(found.item)
    } else if (found.status === "failed") {
      // Things or the gate may be away, and the rest would fail too.
      lookups.set(id, now() + THINGS_LOOKUP_RETRY_MS)
      if (known.missed.has(id)) missed.add(id)
      lookupFailed = true
      break
    } else unsettled.push({ id, missing: found.status === "missing" })
  }
  const trashed =
    unsettled.length === 0 ? new Set<string>() : await trashedIds(client)
  for (const { id, missing } of unsettled) {
    if (trashed.has(id)) gone.push({ id, closeAs: "dismissed" })
    else if (!missing) lookups.set(id, now() + THINGS_LOOKUP_AGAIN_MS)
    // Five empty lists can be a Things that has not loaded its database, where nothing is found.
    else if (known.missed.has(id) && itemsFetched > 0)
      gone.push({ id, closeAs: "dismissed" })
    else {
      lookups.set(id, now() + THINGS_LOOKUP_RETRY_MS)
      if (itemsFetched > 0) missed.add(id)
    }
  }

  const items = [...byId.values()]
  // Things gives a modification date with no time, so a second change on one day keeps the date.
  // The digest covers every stored field, and tells such a change too.
  const heads = indexedHeads(db)
  const changedItems = items.filter(
    (item) => heads.get(thingsTodoRef(item.id)) !== todoDigest(item)
  )
  const nextCursor = JSON.stringify({
    nextLookups: Object.fromEntries(lookups),
    missed: [...missed],
  })

  const recordNow = (): void =>
    recordTodosNow(
      db,
      [...items, ...canceled],
      gone
        .map(({ id }) => id)
        .filter((id) => !canceled.some((item) => item.id === id))
    )

  if (changedItems.length === 0 && gone.length === 0) {
    if (nextCursor !== cursor)
      ingestBatch(db, {
        connector: THINGS_CONNECTOR,
        stream: THINGS_STREAM,
        documents: [],
        nextCursor,
      })
    recordTodoFacts(db, items)
    await writeQueueFor(db).run(recordNow)
    return {
      itemsFetched,
      itemsIngested: 0,
      obligationsCreated: 0,
      itemsRetired: 0,
      lookupFailed,
    }
  }

  const defaultEntity =
    changedItems.length === 0 ? null : await entities.getDefaultEntityId()
  const documents: IndexedDocument[] = []
  const headChanges: DocumentHeadChange[] = gone.map(({ id }) => ({
    source: THINGS_CONNECTOR,
    sourceRef: thingsTodoRef(id),
    sha256: null,
  }))
  const itemsWithDocs: {
    item: GateThingsTodoItem
    doc: IndexedDocument
    entityId: string
  }[] = []

  for (const item of changedItems) {
    let entityId: string | null = null
    if (item.area) {
      const assigned = await entities.entityForAccount(
        THINGS_CONNECTOR,
        item.area
      )
      if (assigned) entityId = assigned.id
    }
    if (!entityId) {
      entityId = defaultEntity
    }
    if (!entityId) {
      throw new EntityRequiredError(THINGS_CONNECTOR)
    }

    const sourceRef = thingsTodoRef(item.id)
    const body = item.name + (item.notes ? `\n\n${item.notes}` : "")
    const docDigest = todoDigest(item)

    const doc: IndexedDocument = {
      sha256: docDigest,
      source: THINGS_CONNECTOR,
      sourceRef,
      mime: THINGS_MIME,
      title: item.name,
      body,
      entityId,
      occurredAt: item.modificationDate ?? item.creationDate ?? undefined,
    }

    documents.push(doc)
    headChanges.push({
      source: THINGS_CONNECTOR,
      sourceRef,
      sha256: docDigest,
    })
    itemsWithDocs.push({ item, doc, entityId })
  }

  // Closed before the head is retired: a run stopped in between finds the to-do open and asks again.
  for (const { id, closeAs } of gone)
    await closeVersions(db, thingsTodoRef(id), closeAs)
  ingestBatch(db, {
    connector: THINGS_CONNECTOR,
    stream: THINGS_STREAM,
    documents,
    heads: headChanges,
    nextCursor,
    beforeCommit: recordNow,
  })
  recordTodoFacts(db, items)

  let obligationsCreated = 0
  for (const { item, doc, entityId } of itemsWithDocs) {
    const finished = item.status !== "open"
    const status: ObligationStatus =
      item.status === "completed"
        ? "done"
        : item.status === "canceled"
          ? "dismissed"
          : "open"
    // A completed or canceled to-do closes its earlier obligation as done or dismissed; an edit
    // supersedes it, so it is dismissed and the new version's obligation takes over.
    const earlierCount = await closeVersions(
      db,
      doc.sourceRef,
      finished ? status : "dismissed",
      doc.sha256
    )
    // A finished to-do whose earlier version had an obligation is already recorded by closing it.
    if (!item.dueDate || (finished && earlierCount > 0)) continue
    const action = item.name.length > 0 ? item.name : "Things to-do"
    await insertObligation(db, {
      entityId,
      docId: doc.sha256,
      action,
      party: item.area ?? undefined,
      dueAt: item.dueDate,
      status,
      span: { start: 0, end: action.length },
    })
    obligationsCreated++
  }

  return {
    itemsFetched,
    itemsIngested: documents.length,
    obligationsCreated,
    itemsRetired: gone.length,
    lookupFailed,
  }
}
