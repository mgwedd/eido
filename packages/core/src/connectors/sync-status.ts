import type { CoreApiConnectorSyncStatus } from "@eido/schemas"
import { EntityRequiredError } from "./ingest-entity"

type Row = CoreApiConnectorSyncStatus["connectors"][number]

/** The fixed codes a failed run reports; never an error message. */
export type SyncFailureReason = Extract<Row, { outcome: "failed" }>["reason"]

/** The code a failed run reports for `error`: a known cause by name, anything else as `run_failed`. */
export function syncFailureReason(error: unknown): SyncFailureReason {
  return error instanceof EntityRequiredError ? "entity_required" : "run_failed"
}

/** What a sync runtime tells the board about each run it makes. */
export type SyncStatusRecorder = {
  /** A run that read the connector to the end. */
  synced: (name: string) => void
  /** A run that threw; only its fixed reason code is kept. */
  failed: (name: string, error: unknown) => void
}

/**
 * Each connector's most recent sync outcome since core started, for `GET /connectors/sync-status`.
 * `name` is the gate's connector name. A run the gate's health check skipped is never recorded.
 */
export function createSyncStatusBoard(now: () => Date = () => new Date()): {
  recorder: SyncStatusRecorder
  list: () => CoreApiConnectorSyncStatus["connectors"]
} {
  const rows = new Map<string, Row>()
  return {
    recorder: {
      synced: (name) =>
        rows.set(name, {
          name,
          outcome: "synced",
          at: now().toISOString(),
        }),
      failed: (name, error) =>
        rows.set(name, {
          name,
          outcome: "failed",
          at: now().toISOString(),
          reason: syncFailureReason(error),
        }),
    },
    list: () => [...rows.values()].sort((a, b) => a.name.localeCompare(b.name)),
  }
}
