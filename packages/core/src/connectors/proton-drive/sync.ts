import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { GateRequestError } from "@eido/gate"
import type { ProtonDriveClient } from "@eido/gate"
import type { ProtonDriveFile } from "@eido/schemas"
import { writeQueueFor } from "../../db/write-queue"
import { getCursor, ingestBatch } from "../../index/index"
import type { DocumentHeadChange, IndexedDocument } from "../../index/index"
import type { Parser } from "../../parsers/index"
import { syncBegan, syncBehind, syncEnded, syncOff } from "../sync-runs"
import type { SyncStatusRecorder } from "../sync-status"
import { pdfText } from "../files/pdf"
import { classifyFileMime, normalizeTextBody, TEXT } from "../files/reads"

// Files from the owner's signed Proton Drive folders, read through the gate into the index
// (ADR 0022). Core is given folder ids and names, never a link. A folder is listed every few
// hours and a file is fetched only when its revision, name or place changed, because Proton asks
// other clients not to poll. A folder that is no longer signed leaves the index on the next tick.

export const PROTON_DRIVE = "proton-drive"
export const PROTON_DRIVE_LIST_EVERY_MS = 6 * 60 * 60_000
const RETRY_AFTER_MS = 30 * 60_000
/** Committed at a time, so a long first sync keeps what it has when it is cut short. */
const BATCH_FILES = 20
const PDF = /\.pdf$/i

/** What was indexed of a folder: each file's id with a digest of its revision, name and place. */
type Cursor = { files: Record<string, string>; listedAt?: string }

function cursorOf(raw: string | undefined): Cursor {
  if (raw === undefined) return { files: {} }
  try {
    const value: unknown = JSON.parse(raw)
    if (
      typeof value === "object" &&
      value !== null &&
      "files" in value &&
      typeof value.files === "object" &&
      value.files !== null
    )
      return {
        files: Object.fromEntries(
          Object.entries(value.files).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string"
          )
        ),
        ...("listedAt" in value && typeof value.listedAt === "string"
          ? { listedAt: value.listedAt }
          : {}),
      }
  } catch {
    // An unreadable cursor means everything is fetched again.
  }
  return { files: {} }
}

export const driveSourceRef = (folder: string, file: string) =>
  JSON.stringify([folder, file])

const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex")

const stateOf = (file: ProtonDriveFile) =>
  digest([file.revision, file.path, file.name]).slice(0, 32)

/** The word for a failure; a gate's own message is not repeated in the log. */
const word = (error: unknown) =>
  error instanceof GateRequestError
    ? `gate_${String(error.status)}`
    : "gate_unavailable"

export type ProtonDriveSync = {
  /** Does what is due: removes unsigned folders, and lists the ones not listed for a while. */
  tick: () => Promise<void>
  /** Stores nothing more. A read under way is left to end on its own. */
  stop: () => void
}

export function createProtonDriveSync(deps: {
  db: DatabaseSync
  drive: ProtonDriveClient
  parser: Pick<Parser, "parseBytes"> | undefined
  entityId: () => Promise<string | undefined>
  onIngested: (documents: readonly IndexedDocument[]) => void
  syncStatus?: SyncStatusRecorder
  log: (event: string, fields: Record<string, string | number>) => void
  now?: () => number
}): ProtonDriveSync {
  const { db, drive } = deps
  const now = deps.now ?? Date.now
  const retryAt = new Map<string, number>()
  let running: Promise<void> | undefined
  let stopped = false

  const commit = async (
    folder: string,
    cursor: Cursor,
    documents: IndexedDocument[],
    heads: DocumentHeadChange[]
  ) => {
    if (stopped) throw new Error("core is stopping")
    return writeQueueFor(db).run(() =>
      ingestBatch(db, {
        connector: PROTON_DRIVE,
        stream: folder,
        nextCursor: JSON.stringify(cursor),
        documents,
        heads,
      })
    )
  }

  /** The indexed files of a folder, by the file's id. */
  function indexed(folder: string): string[] {
    return db
      .prepare(
        "SELECT source_ref FROM document_heads WHERE source = ? AND sha256 IS NOT NULL"
      )
      .all(PROTON_DRIVE)
      .flatMap((row) => {
        const ref: unknown = JSON.parse(String(row["source_ref"]))
        return Array.isArray(ref) &&
          ref[0] === folder &&
          typeof ref[1] === "string"
          ? [ref[1]]
          : []
      })
  }
  const removed = (folder: string, file: string): DocumentHeadChange => ({
    source: PROTON_DRIVE,
    sourceRef: driveSourceRef(folder, file),
    sha256: null,
  })

  async function textOf(
    folder: string,
    file: ProtonDriveFile
  ): Promise<string> {
    if (!TEXT.test(file.name) && !PDF.test(file.name)) return ""
    const { contentBase64 } = await drive.read(folder, file.id)
    const data = Buffer.from(contentBase64, "base64")
    return normalizeTextBody(
      PDF.test(file.name)
        ? await pdfText(deps.parser, data)
        : new TextDecoder("utf-8", { fatal: true }).decode(data)
    )
  }

  async function syncFolder(folder: string): Promise<void> {
    const listing = await drive.list(folder)
    const cursor = cursorOf(getCursor(db, PROTON_DRIVE, folder)?.cursor)
    const entityId = await deps.entityId()
    const files: Record<string, string> = { ...cursor.files }
    let documents: IndexedDocument[] = []
    let heads: DocumentHeadChange[] = []
    let skipped = 0
    const flush = async (listedAt?: string) => {
      const batch = documents
      const result = await commit(
        folder,
        { files, ...(listedAt === undefined ? {} : { listedAt }) },
        batch,
        heads
      )
      documents = []
      heads = []
      if (result.inserted > 0) deps.onIngested(batch)
    }
    for (const file of listing.files) {
      const state = stateOf(file)
      if (files[file.id] === state) continue
      let body: string
      try {
        body = await textOf(folder, file)
      } catch (error) {
        // Proton or the gate is out of reach: stop, and keep what is done. Anything else is
        // about this file, whose old text is no longer what the folder holds.
        if (error instanceof GateRequestError && error.status !== 404) {
          await flush()
          throw error
        }
        skipped += 1
        heads.push(removed(folder, file.id))
        delete files[file.id]
        continue
      }
      const title = [...file.path, file.name].join("/")
      const sourceRef = driveSourceRef(folder, file.id)
      const sha256 = digest([sourceRef, title, body])
      documents.push({
        sha256,
        source: PROTON_DRIVE,
        sourceRef,
        mime: classifyFileMime(file.name),
        title,
        body,
        ...(entityId === undefined ? {} : { entityId }),
      })
      heads.push({ source: PROTON_DRIVE, sourceRef, sha256 })
      files[file.id] = state
      if (documents.length >= BATCH_FILES) await flush()
    }
    // Only a listing that saw everything shows that a file is gone.
    if (!listing.truncated && listing.unreadable === 0) {
      const present = new Set(listing.files.map(({ id }) => id))
      for (const id of indexed(folder))
        if (!present.has(id)) {
          heads.push(removed(folder, id))
          delete files[id]
        }
    }
    await flush(new Date(now()).toISOString())
    deps.log("proton_drive_synced", {
      files: listing.files.length,
      skipped: skipped + listing.unreadable,
      truncated: listing.truncated ? 1 : 0,
    })
  }

  async function run(): Promise<void> {
    let signed: string[]
    try {
      signed = (await drive.folders()).folders.map(({ id }) => id)
      if (stopped) return
    } catch {
      // The gate is down or cannot verify the folders. Nothing is read or removed on that.
      return
    }
    const known = db
      .prepare("SELECT stream, cursor FROM cursors WHERE connector = ?")
      .all(PROTON_DRIVE)
      .map((row) => String(row["stream"]))
    for (const folder of known)
      if (!signed.includes(folder) && indexed(folder).length > 0)
        await commit(
          folder,
          { files: {} },
          [],
          indexed(folder).map((file) => removed(folder, file))
        )
    if (signed.length === 0) {
      deps.syncStatus?.idle(PROTON_DRIVE)
      return syncOff(db, PROTON_DRIVE)
    }
    let read = false
    for (const folder of signed) {
      const { listedAt } = cursorOf(getCursor(db, PROTON_DRIVE, folder)?.cursor)
      const due =
        listedAt === undefined ||
        now() - Date.parse(listedAt) >= PROTON_DRIVE_LIST_EVERY_MS
      if (!due || now() < (retryAt.get(folder) ?? 0)) continue
      if (stopped) return
      await syncBegan(db, PROTON_DRIVE)
      if (listedAt === undefined) await syncBehind(db, PROTON_DRIVE)
      try {
        await syncFolder(folder)
        retryAt.delete(folder)
        read = true
      } catch (error) {
        if (stopped) return
        retryAt.set(folder, now() + RETRY_AFTER_MS)
        deps.syncStatus?.failed(PROTON_DRIVE, error)
        deps.log("proton_drive_sync_failed", { reason: word(error) })
      }
    }
    // A folder that waits to be tried again is not made good by another that was read.
    if (read && !signed.some((folder) => retryAt.has(folder)))
      deps.syncStatus?.synced(PROTON_DRIVE)
    if (stopped) return
    // As far as the folder that was listed longest ago. One never listed keeps it catching up.
    const listed = signed.map(
      (folder) =>
        cursorOf(getCursor(db, PROTON_DRIVE, folder)?.cursor).listedAt ?? ""
    )
    const oldest = listed.sort()[0]
    if (oldest !== undefined && oldest !== "")
      await syncEnded(db, PROTON_DRIVE, { syncedAt: oldest })
  }

  return {
    tick: () => {
      running ??= run().finally(() => {
        running = undefined
      })
      return running
    },
    stop: () => {
      stopped = true
    },
  }
}
