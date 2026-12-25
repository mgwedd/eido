import type { DatabaseSync } from "node:sqlite"
import type { Logger } from "@eido/schemas"
import { getCursor } from "../../index/ingest"
import type { IndexedDocument } from "../../index/ingest"
import { syncBegan, syncBehind, syncEnded, syncOff } from "../sync-runs"
import type { SyncStatusRecorder } from "../sync-status"
import type { FilesFacade } from "./reads"

/** The name the sync status and the doctor know this sync by. */
export const FILES_CONNECTOR = "files"

/** How often core asks the gate which folders are approved, so a new one is read within a minute. */
export const FILES_TICK_INTERVAL_MS = 60_000
/**
 * How often each approved folder is read again. The helper's listing gives no size or change time, so
 * a read opens every file in the folder. `files_search` reads its folder at once whatever this says.
 */
export const FILES_SYNC_EVERY_MS = 30 * 60_000
/** The wait after a second failed read in a row; the first is tried again at the next tick. */
export const FILES_SECOND_RETRY_MS = 5 * 60_000

export type ScheduledFilesDeps = {
  db: DatabaseSync
  files: Pick<FilesFacade, "roots" | "sync">
  /** Called with the documents of a read that were not passed on since core started. */
  onIngested: (documents: readonly IndexedDocument[]) => void
  syncStatus?: SyncStatusRecorder
  log: Logger
  now?: () => number
}

/** The wait after this many failed reads in a row. Zero is the next tick, a minute later. */
function waitAfter(failures: number): number {
  if (failures === 1) return 0
  return failures === 2 ? FILES_SECOND_RETRY_MS : FILES_SYNC_EVERY_MS
}

/**
 * One tick of the opt-in file sync: reads each approved folder that is due, one run at a time. Every
 * document is passed on once after core starts, so one whose extraction a restart cut short is taken
 * up again, and after that only when its content changed. A folder that cannot be read does not stop
 * the others. It is tried again a minute later, then after five, then like any other folder.
 */
export function createScheduledFiles({
  db,
  files,
  onIngested,
  syncStatus,
  log,
  now = Date.now,
}: ScheduledFilesDeps): () => Promise<void> {
  const next = new Map<
    string,
    { dueAt: number; failures: number; readAt?: number }
  >()
  const passedOn = new Set<string>()
  const readFolder = async (id: string): Promise<void> => {
    const { documents } = await files.sync(id)
    const fresh = documents.filter(({ sha256 }) => !passedOn.has(sha256))
    if (fresh.length === 0) return
    onIngested(fresh)
    for (const { sha256 } of fresh) passedOn.add(sha256)
  }
  const failed = (error: unknown): void => {
    syncStatus?.failed(FILES_CONNECTOR, error)
    log("files_sync_failed", { reason: "files_unavailable" })
  }
  /** Whether the folder was ever read, by this core or an earlier one. */
  const known = (id: string): boolean =>
    getCursor(db, FILES_CONNECTOR, id) !== null
  let running: Promise<void> | undefined
  const run = async (): Promise<void> => {
    let roots: { id: string }[]
    try {
      roots = (await files.roots()).roots
    } catch (error) {
      return failed(error)
    }
    if (roots.length === 0) {
      syncStatus?.idle(FILES_CONNECTOR)
      return syncOff(db, FILES_CONNECTOR)
    }
    let read = false
    for (const { id } of roots) {
      const at = now()
      const last = next.get(id)
      if (last !== undefined && at < last.dueAt) continue
      await syncBegan(db, FILES_CONNECTOR)
      if (!known(id)) await syncBehind(db, FILES_CONNECTOR)
      try {
        await readFolder(id)
        next.set(id, {
          dueAt: at + FILES_SYNC_EVERY_MS,
          failures: 0,
          readAt: at,
        })
        read = true
      } catch (error) {
        const failures = (last?.failures ?? 0) + 1
        next.set(id, { ...last, dueAt: at + waitAfter(failures), failures })
        failed(error)
      }
    }
    // A folder that waits to be tried again is not made good by another that was read.
    if (read && roots.every(({ id }) => next.get(id)?.failures === 0))
      syncStatus?.synced(FILES_CONNECTOR)
    // As far as the folder that was read longest ago.
    const readAt = Math.min(
      ...roots.map(({ id }) => next.get(id)?.readAt ?? -Infinity)
    )
    if (Number.isFinite(readAt))
      await syncEnded(db, FILES_CONNECTOR, {
        syncedAt: new Date(readAt).toISOString(),
      })
  }
  return () => {
    running ??= run().finally(() => {
      running = undefined
    })
    return running
  }
}
