import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { getCursor, ingestBatch } from "../../index/index"
import type { IndexedDocument } from "../../index/index"
import type { DocumentHeadChange } from "../../index/index"
import { ingestEntityId } from "../ingest-entity"
import { writeQueueFor } from "../../db/write-queue"
import type { IngestAccount } from "../ingest-entity"
import { DriveError } from "./client"
import type { DriveChange, DriveClient, DriveFile } from "./client"

/** The connector name in the ledger, the gate's health record and the egress proxy. */
export const DRIVE_CONNECTOR = "drive"

/**
 * `reconcileSince` marks a listing that restarted after the changes token expired: the time the recovery began.
 * A re-list cannot report removals, so when it ends, an indexed file whose head the listing never touched since
 * then is gone from Drive.
 */
type Cursor = {
  phase: "list" | "changes"
  token: string
  page?: string
  reconcileSince?: string
}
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
    ("reconcileSince" in value && typeof value.reconcileSince !== "string")
  )
    throw new DriveError("invalid_response")
  return {
    phase: value.phase === "list" ? "list" : "changes",
    token: value.token,
    ...("page" in value && typeof value.page === "string"
      ? { page: value.page }
      : {}),
    ...("reconcileSince" in value && typeof value.reconcileSince === "string"
      ? { reconcileSince: value.reconcileSince }
      : {}),
  }
}
/**
 * A cursor and its documents commit in one transaction. The pre-list changes token closes the initial listing race.
 * When Drive expires the saved changes token (HTTP 410), the cursor is dropped and the listing restarts from a fresh
 * start page token. Documents already indexed stay: ingest dedupes by hash. Once per run, so a feed that keeps
 * answering 410 fails instead of looping. A re-list cannot see removals, so the cursor remembers when the recovery
 * began and the final listing page removes each indexed file the listing did not mention since (a file deleted or
 * trashed while the cursor was expired), in the same commit that moves the cursor on.
 */
export async function syncDrive(options: {
  db: DatabaseSync
  client: DriveClient
  account: IngestAccount
  /** Called with each committed page's documents that stored something new. */
  onIngested?: (documents: readonly IndexedDocument[]) => void
}) {
  const entityId = await ingestEntityId("drive", options.account)
  const saved = getCursor(options.db, "drive", "files")
  let current: Cursor =
    saved === null
      ? { phase: "list", token: await options.client.startPageToken() }
      : cursor(saved.cursor)
  const commit = (
    documents: IndexedDocument[],
    heads: DocumentHeadChange[],
    next: Cursor
  ) =>
    writeQueueFor(options.db).run(() =>
      ingestBatch(options.db, {
        connector: "drive",
        stream: "files",
        documents,
        heads,
        nextCursor: JSON.stringify(next),
      })
    )
  if (saved === null) await commit([], [], current)
  let inserted = 0
  let skipped = 0
  let recovered = false
  for (;;) {
    let events: DriveChange[]
    let nextPageToken: string | undefined
    let newStartPageToken: string | undefined
    if (current.phase === "list") {
      const page = await options.client.listFiles(
        current.page === undefined ? {} : { pageToken: current.page }
      )
      events = page.files.map((file) => ({ kind: "upsert", file }))
      nextPageToken = page.nextPageToken
    } else {
      let page: Awaited<ReturnType<DriveClient["changes"]>>
      try {
        page = await options.client.changes(current.token)
      } catch (error) {
        if (
          !(error instanceof DriveError) ||
          error.code !== "cursor_expired" ||
          recovered
        )
          throw error
        recovered = true
        current = {
          phase: "list",
          token: await options.client.startPageToken(),
          reconcileSince: new Date().toISOString(),
        }
        await commit([], [], current)
        continue
      }
      events = page.changes
      nextPageToken = page.nextPageToken
      newStartPageToken = page.newStartPageToken
    }
    // A change page can mention the same file more than once. Only its final state
    // matters, and a removed file cannot be fetched after the removal.
    const latest = new Map<string, DriveChange>()
    for (const event of events) {
      const id = event.kind === "removed" ? event.fileId : event.file.id
      latest.delete(id)
      latest.set(id, event)
    }
    const documents: IndexedDocument[] = []
    const heads: DocumentHeadChange[] = []
    for (const event of latest.values()) {
      if (event.kind === "removed") {
        heads.push({ source: "drive", sourceRef: event.fileId, sha256: null })
        continue
      }
      const { file } = event
      if (!supported(file)) {
        skipped += 1
        heads.push({ source: "drive", sourceRef: file.id, sha256: null })
        continue
      }
      const text = await fileText(options.client, file.id)
      if (text === undefined) {
        skipped += 1
        heads.push({ source: "drive", sourceRef: file.id, sha256: null })
        continue
      }
      const sha256 = createHash("sha256")
        .update(`${file.id}\0${file.name}\0${file.mimeType}\0${text}`)
        .digest("hex")
      documents.push({
        sha256,
        source: "drive",
        sourceRef: file.id,
        mime: file.mimeType,
        title: file.name,
        body: text,
        entityId,
      })
      heads.push({ source: "drive", sourceRef: file.id, sha256 })
    }
    let next: Cursor
    if (current.phase === "list") {
      if (nextPageToken === undefined) {
        next = { phase: "changes", token: current.token }
        if (current.reconcileSince !== undefined)
          for (const sourceRef of unlisted(
            options.db,
            current.reconcileSince,
            latest
          ))
            heads.push({ source: "drive", sourceRef, sha256: null })
      } else next = { ...current, page: nextPageToken }
    } else {
      const token = nextPageToken ?? newStartPageToken
      if (typeof token !== "string") throw new DriveError("invalid_response")
      next = { phase: "changes", token }
    }
    const result = await commit(documents, heads, next)
    if (result.inserted > 0) options.onIngested?.(documents)
    inserted += result.inserted
    skipped += result.skipped
    const done = current.phase === "changes" && nextPageToken === undefined
    current = next
    if (done) return { inserted, skipped }
  }
}
/**
 * The text of one file. A file whose content cannot be read on any run (a PDF the parser refuses, one
 * over the size limit, one its owner made not downloadable) has empty text, so it is still found by
 * name, as a mail attachment is. Undefined when the file is gone or changed to an unsupported type
 * since it was listed. Any other failure throws and stops the run with the cursor unmoved.
 */
async function fileText(
  client: DriveClient,
  id: string
): Promise<string | undefined> {
  try {
    return (await client.getFileText(id)).text
  } catch (error) {
    if (!(error instanceof DriveError)) throw error
    switch (error.code) {
      case "invalid_pdf":
      case "too_large":
      case "not_downloadable":
        return ""
      case "not_found":
      case "unsupported_type":
        return undefined
      default:
        throw error
    }
  }
}
/** Indexed Drive files no listing page has touched since `since`, other than those on the page being committed. */
function unlisted(
  db: DatabaseSync,
  since: string,
  onLastPage: ReadonlyMap<string, DriveChange>
) {
  return db
    .prepare(
      "SELECT source_ref FROM document_heads WHERE source = 'drive' AND sha256 IS NOT NULL AND updated_at < ?"
    )
    .all(since)
    .map((row) => String(row["source_ref"]))
    .filter((sourceRef) => !onLastPage.has(sourceRef))
}
function supported(file: DriveFile) {
  return (
    file.mimeType === "application/vnd.google-apps.document" ||
    file.mimeType === "application/pdf" ||
    file.mimeType.startsWith("text/")
  )
}
