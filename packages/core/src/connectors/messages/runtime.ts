import type { DatabaseSync } from "node:sqlite"
import { forgetGoneDays } from "../../access/feed"
import { writeQueueFor } from "../../db/write-queue"
import { healthAwareSyncRunner } from "../health-aware-sync"
import type { ConnectorHealthReader } from "../health-aware-sync"
import type { IngestEntities } from "../ingest-entity"
import { recordedSync, syncOff } from "../sync-runs"
import type { SyncStatusRecorder } from "../sync-status"
import { MESSAGES_CONNECTOR, sweepDeletedMessages, syncMessages } from "./sync"
import type { MessagesClient } from "./sync"

/** How often the runtime asks which indexed messages are gone: deletion is found by sweep only. */
export const MESSAGES_PRESENT_INTERVAL_MS = 15 * 60_000

/** How long a day whose texts are all gone is still told of as gone. */
export const GONE_DAYS = 90

/** The data plane's log: an event name and string fields, never a message's text. */
export type MessagesSyncLog = (
  event: string,
  fields?: Readonly<Record<string, string>>
) => void

export interface MessagesSyncRuntime {
  db: DatabaseSync
  gate: ConnectorHealthReader
  client: MessagesClient
  entities: Pick<IngestEntities, "getDefaultEntityId">
  /** Called after a run that stored or removed something, as the other syncs do. */
  onBatchCommitted?: () => void
  syncStatus?: SyncStatusRecorder
  log: MessagesSyncLog
  presentIntervalMs?: number
  now?: () => number
}

/**
 * One Messages run at a time, for the scheduler: a sync from the stored cursor, then, at most
 * every `presentIntervalMs`, a sweep that removes the text of deleted messages. The gate's
 * connector health decides whether a run may read; a skipped run sends nothing. A failure logs a
 * fixed reason, never the error text, and the next tick tries again.
 */
export function createMessagesSyncRuntime(
  input: MessagesSyncRuntime
): () => Promise<void> {
  const { db, gate, client, entities, onBatchCommitted, syncStatus, log } =
    input
  const interval = input.presentIntervalMs ?? MESSAGES_PRESENT_INTERVAL_MS
  const now = input.now ?? Date.now
  let lastSweep: number | undefined
  let running: Promise<void> | undefined
  return async () => {
    if (running !== undefined) return running
    running = (async () => {
      try {
        const run = await healthAwareSyncRunner(gate)(
          MESSAGES_CONNECTOR,
          async () => {
            const synced = await recordedSync(db, MESSAGES_CONNECTOR, () =>
              syncMessages({ db, client, entities })
            )
            const due = lastSweep === undefined || now() - lastSweep >= interval
            if (!due) return { ...synced, swept: 0 }
            const swept = await sweepDeletedMessages({ db, client })
            const day = new Date(now() - GONE_DAYS * 86_400_000)
            await writeQueueFor(db).run(() =>
              forgetGoneDays(db, day.toISOString().slice(0, 10))
            )
            lastSweep = now()
            return { ...synced, swept: swept.removed }
          },
          () => syncOff(db, MESSAGES_CONNECTOR)
        )
        if (run.status === "skipped")
          return syncStatus?.idle(MESSAGES_CONNECTOR)
        syncStatus?.synced(MESSAGES_CONNECTOR)
        const { ingested, removed, swept } = run.result
        if (ingested === 0 && removed === 0 && swept === 0) return
        log("messages_synced", {
          ingested: String(ingested),
          removed: String(removed + swept),
        })
        onBatchCommitted?.()
      } catch (error) {
        syncStatus?.failed(MESSAGES_CONNECTOR, error)
        log("messages_sync_failed", { reason: "run_failed" })
      } finally {
        running = undefined
      }
    })()
    return running
  }
}
