import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { getCursor, ingestBatch } from "../../index/index"
import type { IndexedDocument } from "../../index/index"
import type { DocumentHeadChange } from "../../index/index"
import { ingestEntityId } from "../ingest-entity"
import { writeQueueFor } from "../../db/write-queue"
import type { IngestAccount } from "../ingest-entity"
import { syncBegan, syncBehind, syncEnded } from "../sync-runs"
import { DriveError, hasText } from "./client"
import type { DriveChange, DriveClient, ListedDriveFile } from "./client"

// Drive is read in two steps, because listing it is cheap and downloading it is not. The check asks
// what changed (one request for up to 1,000 files) and records it in `drive_files`. The read then
// downloads the files whose content the index does not hold, newest first, a few per run. Each file
// is stored on its own, so one that fails costs only itself (ADR 0014, "Amendment: a quiet Drive").

/** The connector name in the ledger, the gate's health record and the egress proxy. */
export const DRIVE_CONNECTOR = "drive"

const HOUR_MS = 60 * 60_000
/** A file that cannot be read is tried again after 1 hour, 6 hours, 36 hours and 9 days, then left. */
const MAX_ATTEMPTS = 5
const retryDelayMs = (attempts: number) => HOUR_MS * 6 ** (attempts - 1)
/** Failures in a row that end a run: more likely an outage than that many bad files. */
const MAX_FAILURES_IN_A_ROW = 3
/**
 * A file indexed before `drive_files` existed counts as read when it was stored at least this long
 * after its last edit. The margin covers two clocks and an edit made while it was being read.
 */
const SETTLED_MS = HOUR_MS

/** `checkedAt` is when Drive last had no more changes to report. */
type Cursor =
  | { phase: "list"; token: string; page?: string }
  | { phase: "changes"; token: string; checkedAt?: string }

function cursor(raw: string): Cursor {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new DriveError("invalid_response")
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("phase" in value) ||
    !["list", "changes"].includes(String(value.phase)) ||
    !("token" in value) ||
    typeof value.token !== "string" ||
    ("page" in value && typeof value.page !== "string") ||
    ("checkedAt" in value && typeof value.checkedAt !== "string")
  )
    throw new DriveError("invalid_response")
  if (value.phase === "list")
    return {
      phase: "list",
      token: value.token,
      ...("page" in value && typeof value.page === "string"
        ? { page: value.page }
        : {}),
    }
  return {
    phase: "changes",
    token: value.token,
    ...("checkedAt" in value && typeof value.checkedAt === "string"
      ? { checkedAt: value.checkedAt }
      : {}),
  }
}

/** Whether Drive should be asked for changes: never asked, part-way through, or `everyMs` ago. */
export function driveCheckDue(
  db: DatabaseSync,
  everyMs: number,
  now: number
): boolean {
  const saved = getCursor(db, DRIVE_CONNECTOR, "files")
  if (saved === null) return true
  const current = cursor(saved.cursor)
  if (current.phase === "list" || current.checkedAt === undefined) return true
  return now - Date.parse(current.checkedAt) >= everyMs
}

export type DriveSyncResult = {
  /** Whether this run asked Drive what changed. */
  checked: boolean
  /** Files whose content was asked for, whatever came back. */
  read: number
  /** Documents stored that the index did not have. */
  inserted: number
  /** Files that could not be read this time. */
  failed: number
  /** Files whose current content the index does not hold yet. */
  waiting: number
}

type Options = {
  db: DatabaseSync
  client: DriveClient
  account: IngestAccount
  /** Called with each committed batch's documents that stored something new. */
  onIngested?: (documents: readonly IndexedDocument[]) => void
  /** How old the last check may be before Drive is asked again. Absent: every run asks. */
  checkEveryMs?: number
  /** The most files to download in this run. Absent: all that wait. */
  maxReads?: number
  now?: () => number
}

/** One run: the check when it is due, then the reads this run may make. */
export async function syncDrive(options: Options): Promise<DriveSyncResult> {
  const { db } = options
  const now = options.now ?? Date.now
  const entityId = await ingestEntityId(DRIVE_CONNECTOR, options.account)
  const checked = driveCheckDue(db, options.checkEveryMs ?? 0, now())
  if (checked) await syncBegan(db, DRIVE_CONNECTOR)
  const listed = checked ? await checkDrive(options, entityId, now) : 0
  const reads = await readWaiting(options, entityId, now)
  await recordProgress(db)
  return {
    checked,
    read: reads.read,
    inserted: listed + reads.inserted,
    failed: reads.failed,
    waiting: waitingFiles(db),
  }
}

/**
 * Drive was read up to its last check. Files nobody tried to read yet are a backfill; one that
 * could not be read is tried again for days and is not waited for.
 */
async function recordProgress(db: DatabaseSync): Promise<void> {
  const saved = getCursor(db, DRIVE_CONNECTOR, "files")
  if (saved === null) return
  const current = cursor(saved.cursor)
  if (current.phase === "list" || current.checkedAt === undefined) return
  const untried = db
    .prepare(
      "SELECT 1 FROM drive_files WHERE read_revision IS NOT revision AND attempts = 0 LIMIT 1"
    )
    .get()
  await syncEnded(db, DRIVE_CONNECTOR, {
    caughtUp: untried === undefined,
    syncedAt: current.checkedAt,
  })
}

/**
 * Records what Drive holds. A cursor and its rows commit in one transaction, page by page. The changes
 * token taken before the first listing closes the race between the two. When Drive refuses the saved
 * changes token (HTTP 410) the listing starts over from a fresh one, and when it refuses a listing's
 * page token the listing starts over from its first page; each once per run, so a feed that keeps
 * refusing fails instead of looping. The end of a listing removes every indexed file it did not name.
 * Returns how many documents it stored: a renamed file is stored again with the text already held.
 */
async function checkDrive(
  { db, client, onIngested }: Options,
  entityId: string,
  now: () => number
): Promise<number> {
  const saved = getCursor(db, DRIVE_CONNECTOR, "files")
  let inserted = 0
  let relisted = false
  let restarted = false

  async function startListing(token: string): Promise<Cursor> {
    const next: Cursor = { phase: "list", token }
    await syncBehind(db, DRIVE_CONNECTOR)
    await commit(db, next, [], [], () =>
      db.exec("UPDATE drive_files SET listed = 0")
    )
    return next
  }

  let current =
    saved === null
      ? await startListing(await client.startPageToken())
      : cursor(saved.cursor)
  for (;;) {
    let changes: DriveChange[]
    let next: Cursor
    let done = false
    if (current.phase === "list") {
      let page: Awaited<ReturnType<DriveClient["listFilesWithText"]>>
      try {
        page = await client.listFilesWithText(
          current.page === undefined ? {} : { pageToken: current.page }
        )
      } catch (error) {
        if (!expired(error) || restarted) throw error
        restarted = true
        current = await startListing(current.token)
        continue
      }
      changes = page.files.map((file) => ({ kind: "upsert", file }))
      next =
        page.nextPageToken === undefined
          ? { phase: "changes", token: current.token }
          : { ...current, page: page.nextPageToken }
    } else {
      let page: Awaited<ReturnType<DriveClient["changes"]>>
      try {
        page = await client.changes(current.token)
      } catch (error) {
        if (!expired(error) || relisted) throw error
        relisted = true
        current = await startListing(await client.startPageToken())
        continue
      }
      changes = page.changes
      const token = page.nextPageToken ?? page.newStartPageToken
      if (token === undefined) throw new DriveError("invalid_response")
      done = page.nextPageToken === undefined
      next = {
        phase: "changes",
        token,
        ...(done ? { checkedAt: new Date(now()).toISOString() } : {}),
      }
    }
    // A page can mention the same file more than once. Only its final state matters.
    const latest = new Map<string, DriveChange>()
    for (const change of changes) {
      const id = change.kind === "removed" ? change.fileId : change.file.id
      latest.delete(id)
      latest.set(id, change)
    }
    const files: { file: ListedDriveFile; readRevision: string | null }[] = []
    const documents: IndexedDocument[] = []
    const gone: string[] = []
    for (const [id, change] of latest) {
      if (change.kind === "removed" || !hasText(change.file.mimeType)) {
        gone.push(id)
        continue
      }
      const { file } = change
      const indexed = indexedFile(db, id)
      const readRevision = revisionHeld(db, file, indexed)
      files.push({ file, readRevision })
      if (
        indexed !== undefined &&
        readRevision === revisionOf(file) &&
        indexed.title !== file.name
      )
        documents.push(
          documentOf(file, storedText(db, indexed.sha256), entityId)
        )
    }
    if (current.phase === "list" && next.phase === "changes")
      gone.push(...unlisted(db, latest))
    const heads: DocumentHeadChange[] = [
      ...gone.map((sourceRef) => headOf(sourceRef, null)),
      ...documents.map(({ sourceRef, sha256 }) => headOf(sourceRef, sha256)),
    ]
    const result = await commit(db, next, documents, heads, () => {
      for (const id of gone) forget(db, id)
      for (const { file, readRevision } of files)
        remember(db, file, readRevision)
    })
    if (result.inserted > 0) onIngested?.(documents)
    inserted += result.inserted
    current = next
    if (done) return inserted
  }
}

/**
 * Downloads the files whose content the index does not hold, newest edit first, and stores each as it
 * arrives. A file that cannot be read is indexed by name, so it is still found, and tried again
 * later; the others go on. The run ends early, keeping what it stored, when Google or the gate asks
 * for a pause or several files in a row fail. A spent budget or a gate that is down throws.
 */
async function readWaiting(
  { db, client, onIngested, maxReads }: Options,
  entityId: string,
  now: () => number
): Promise<{ read: number; inserted: number; failed: number }> {
  let read = 0
  let inserted = 0
  let failed = 0
  let failuresInARow = 0
  const store = async (
    documents: IndexedDocument[],
    heads: DocumentHeadChange[],
    update: () => void
  ) => {
    const saved = getCursor(db, DRIVE_CONNECTOR, "files")
    if (saved === null) return
    const result = await commit(
      db,
      cursor(saved.cursor),
      documents,
      heads,
      update
    )
    if (result.inserted > 0) onIngested?.(documents)
    inserted += result.inserted
  }
  for (const file of dueFiles(db, maxReads, now())) {
    let text: string
    try {
      read += 1
      text = await fileText(client, file)
    } catch (error) {
      if (!(error instanceof DriveError)) throw error
      if (error.code === "daily_limit" || error.code === "gate_unavailable")
        throw error
      if (error.code === "backing_off") break
      if (error.code === "not_found") {
        await store([], [headOf(file.id, null)], () => forget(db, file.id))
        continue
      }
      failed += 1
      failuresInARow += 1
      const byName =
        indexedFile(db, file.id) === undefined
          ? [documentOf(file, "", entityId)]
          : []
      const attempts = file.attempts + 1
      await store(
        byName,
        byName.map(({ sourceRef, sha256 }) => headOf(sourceRef, sha256)),
        () =>
          db
            .prepare(
              `UPDATE drive_files SET attempts = ?, retry_at = ?,
                 read_revision = CASE WHEN ? THEN revision ELSE read_revision END
               WHERE file_id = ?`
            )
            .run(
              attempts,
              new Date(now() + retryDelayMs(attempts)).toISOString(),
              attempts >= MAX_ATTEMPTS ? 1 : 0,
              file.id
            )
      )
      if (failuresInARow >= MAX_FAILURES_IN_A_ROW) break
      continue
    }
    failuresInARow = 0
    const document = documentOf(file, text, entityId)
    await store([document], [headOf(file.id, document.sha256)], () =>
      db
        .prepare(
          `UPDATE drive_files SET read_revision = revision, attempts = 0, retry_at = NULL
           WHERE file_id = ?`
        )
        .run(file.id)
    )
  }
  return { read, inserted, failed }
}

const expired = (error: unknown): boolean =>
  error instanceof DriveError && error.code === "cursor_expired"

function commit(
  db: DatabaseSync,
  next: Cursor,
  documents: IndexedDocument[],
  heads: DocumentHeadChange[],
  beforeCommit: () => void
) {
  return writeQueueFor(db).run(() =>
    ingestBatch(db, {
      connector: DRIVE_CONNECTOR,
      stream: "files",
      documents,
      heads,
      nextCursor: JSON.stringify(next),
      beforeCommit,
    })
  )
}

/**
 * The text of one file. One whose content no run could read (a PDF the parser refuses, one over the
 * size limit, one its owner made not downloadable) has empty text, so it is still found by name, as
 * a mail attachment is. Any other failure throws.
 */
async function fileText(
  client: DriveClient,
  file: Pick<ListedDriveFile, "id" | "name" | "mimeType">
): Promise<string> {
  try {
    return await client.readText(file)
  } catch (error) {
    if (
      error instanceof DriveError &&
      (error.code === "invalid_pdf" ||
        error.code === "too_large" ||
        error.code === "not_downloadable")
    )
      return ""
    throw error
  }
}

/** What changes only when the content does. A rename or a new share leaves a checksum as it was. */
const revisionOf = (file: ListedDriveFile): string =>
  file.md5Checksum ?? file.modifiedTime

const headOf = (
  sourceRef: string,
  sha256: string | null
): DocumentHeadChange => ({ source: DRIVE_CONNECTOR, sourceRef, sha256 })

function documentOf(
  file: Pick<ListedDriveFile, "id" | "name" | "mimeType">,
  text: string,
  entityId: string
): IndexedDocument {
  return {
    sha256: createHash("sha256")
      .update(`${file.id}\0${file.name}\0${file.mimeType}\0${text}`)
      .digest("hex"),
    source: DRIVE_CONNECTOR,
    sourceRef: file.id,
    mime: file.mimeType,
    title: file.name,
    body: text,
    entityId,
  }
}

type IndexedFile = {
  sha256: string
  mime: string
  title: string
  storedAt: string
}

/** The version of a file the index shows now. */
function indexedFile(db: DatabaseSync, id: string): IndexedFile | undefined {
  const row = db
    .prepare(
      `SELECT h.sha256, h.updated_at, d.mime, t.title FROM document_heads h
       JOIN documents d ON d.sha256 = h.sha256 JOIN document_text t ON t.sha256 = h.sha256
       WHERE h.source = 'drive' AND h.source_ref = ?`
    )
    .get(id)
  return row === undefined
    ? undefined
    : {
        sha256: String(row["sha256"]),
        mime: String(row["mime"]),
        title: String(row["title"]),
        storedAt: String(row["updated_at"]),
      }
}

function storedText(db: DatabaseSync, sha256: string): string {
  const row = db
    .prepare("SELECT body FROM document_text WHERE sha256 = ?")
    .get(sha256)
  return String(row?.["body"] ?? "")
}

/** The revision of `file` the index holds, or null when its content has to be read. */
function revisionHeld(
  db: DatabaseSync,
  file: ListedDriveFile,
  indexed: IndexedFile | undefined
): string | null {
  if (indexed === undefined || indexed.mime !== file.mimeType) return null
  const known = db
    .prepare("SELECT read_revision FROM drive_files WHERE file_id = ?")
    .get(file.id)
  if (known !== undefined)
    return typeof known["read_revision"] === "string"
      ? known["read_revision"]
      : null
  return Date.parse(indexed.storedAt) - Date.parse(file.modifiedTime) >=
    SETTLED_MS
    ? revisionOf(file)
    : null
}

function remember(
  db: DatabaseSync,
  file: ListedDriveFile,
  readRevision: string | null
): void {
  db.prepare(
    `INSERT INTO drive_files (file_id, name, mime, modified_at, revision, read_revision)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (file_id) DO UPDATE SET
       name = excluded.name, mime = excluded.mime, modified_at = excluded.modified_at,
       revision = excluded.revision, read_revision = excluded.read_revision, listed = 1,
       attempts = CASE WHEN revision = excluded.revision THEN attempts ELSE 0 END,
       retry_at = CASE WHEN revision = excluded.revision THEN retry_at END`
  ).run(
    file.id,
    file.name,
    file.mimeType,
    file.modifiedTime,
    revisionOf(file),
    readRevision
  )
}

const forget = (db: DatabaseSync, id: string) =>
  db.prepare("DELETE FROM drive_files WHERE file_id = ?").run(id)

export function waitingFiles(db: DatabaseSync): number {
  const row = db
    .prepare(
      "SELECT count(*) AS n FROM drive_files WHERE read_revision IS NOT revision"
    )
    .get()
  return Number(row?.["n"])
}

function dueFiles(db: DatabaseSync, limit: number | undefined, now: number) {
  return db
    .prepare(
      `SELECT file_id, name, mime, attempts FROM drive_files
       WHERE read_revision IS NOT revision AND (retry_at IS NULL OR retry_at <= ?)
       ORDER BY modified_at DESC LIMIT ?`
    )
    .all(new Date(now).toISOString(), limit ?? -1)
    .map((row) => ({
      id: String(row["file_id"]),
      name: String(row["name"]),
      mimeType: String(row["mime"]),
      attempts: Number(row["attempts"]),
    }))
}

/** Known or indexed files that a finished listing did not name, other than those on its last page. */
function unlisted(
  db: DatabaseSync,
  onLastPage: ReadonlyMap<string, DriveChange>
): string[] {
  return db
    .prepare(
      `SELECT file_id AS id FROM drive_files WHERE listed = 0
       UNION
       SELECT h.source_ref AS id FROM document_heads h
       WHERE h.source = 'drive' AND h.sha256 IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM drive_files f WHERE f.file_id = h.source_ref)`
    )
    .all()
    .map((row) => String(row["id"]))
    .filter((id) => !onLastPage.has(id))
}
