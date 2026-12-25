import type { CoreApiConnectorSyncStatus } from "@eido/schemas"
import { EntityRequiredError } from "./ingest-entity"

type Row = CoreApiConnectorSyncStatus["connectors"][number]

/** The fixed codes a failed run reports; never an error message. */
export type SyncFailureReason = Extract<Row, { outcome: "failed" }>["reason"]

/** The code a failed run reports for `error`: a known cause by name, anything else as `run_failed`. */
export function syncFailureReason(error: unknown): SyncFailureReason {
  return error instanceof EntityRequiredError ? "entity_required" : "run_failed"
}

const REFUSED_WRITES = 3

/** Whether SQLite itself refused, as with a full disk or a damaged file. */
const fromIndex = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR"

/** What a sync runtime tells the board about each run it makes. */
export type SyncStatusRecorder = {
  /** A run that read the connector to the end. */
  synced: (name: string) => void
  /** A run that threw; only its fixed reason code is kept. */
  failed: (name: string, error: unknown) => void
  /** A tick with nothing to read: not set up, not signed, or held back by the gate, which says so. */
  idle: (name: string) => void
}

/** How a sync has been going, for the doctor. */
export type SyncRecord = {
  name: string
  /** Failed runs since the last good one. */
  failures: number
  /** The last run's reason, while it failed. */
  reason?: SyncFailureReason
  /** At least one run ended well since core started. */
  synced: boolean
  /** The last tick found nothing to read. */
  idle: boolean
  /** When the last good run ended, or when the sync was started if there was none yet. */
  since: number
  /** How often this sync reads when all is well. */
  everyMs: number
}

/**
 * Each connector's most recent sync outcome since core started, for `GET /connectors/sync-status`,
 * and how each sync that was started has been going. `name` is the gate's connector name. A run the
 * gate's health check skipped is never an outcome.
 */
export function createSyncStatusBoard(now: () => Date = () => new Date()): {
  recorder: SyncStatusRecorder
  list: () => CoreApiConnectorSyncStatus["connectors"]
  /** Names a sync that core has started, and how often it reads. */
  started: (name: string, everyMs: number) => void
  records: () => SyncRecord[]
  /** Several runs in a row ended in the index refusing a write, whichever sync it was. */
  indexFailing: () => boolean
  /** When a connector was last read to the end, also when a later run failed; null when never. */
  syncedAt: (name: string) => string | null
} {
  let refusedWrites = 0
  const rows = new Map<string, Row>()
  const records = new Map<string, SyncRecord>()
  const note = (name: string, change: (last: SyncRecord) => SyncRecord) => {
    const last = records.get(name)
    if (last !== undefined) records.set(name, change(last))
  }
  const syncedAt = new Map<string, string>()
  return {
    started: (name, everyMs) =>
      records.set(name, {
        name,
        everyMs,
        failures: 0,
        synced: false,
        idle: false,
        since: now().getTime(),
      }),
    indexFailing: () => refusedWrites >= REFUSED_WRITES,
    records: () => [...records.values()],
    recorder: {
      synced: (name) => {
        const at = now().toISOString()
        refusedWrites = 0
        rows.set(name, { name, outcome: "synced", at })
        syncedAt.set(name, at)
        note(name, ({ everyMs }) => ({
          name,
          everyMs,
          failures: 0,
          synced: true,
          idle: false,
          since: now().getTime(),
        }))
      },
      failed: (name, error) => {
        const reason = syncFailureReason(error)
        if (fromIndex(error)) refusedWrites += 1
        rows.set(name, {
          name,
          outcome: "failed",
          at: now().toISOString(),
          reason,
        })
        note(name, (last) => ({
          ...last,
          failures: last.failures + 1,
          reason,
          idle: false,
        }))
      },
      idle: (name) => note(name, (last) => ({ ...last, idle: true })),
    },
    list: () => [...rows.values()].sort((a, b) => a.name.localeCompare(b.name)),
    syncedAt: (name) => syncedAt.get(name) ?? null,
  }
}
