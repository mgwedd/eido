import { connectorProbeDue } from "../connectors/health"
import { failedOnThisMac } from "../connectors/health-aware-sync"
import type { ConnectorHealthReader } from "../connectors/health-aware-sync"
import type { CoreApiConnectorSyncStatus } from "@eido/schemas"

export type BriefInputs = {
  /** The configured connectors whose items a brief lists, by the gate's connector name. */
  connectors: readonly string[]
  gate: ConnectorHealthReader
  /** Each connector's last sync outcome since core started. */
  syncStatus: () => CoreApiConnectorSyncStatus["connectors"]
  /** The work a sync leaves behind (extraction, replies, triage), as it stands at the call. */
  work: () => readonly Promise<void>[]
  now?: () => number
}

/** Whether every promise has already settled; waits one turn of the event loop, not for the work. */
async function allSettled(work: readonly Promise<void>[]): Promise<boolean> {
  return await Promise.race([
    Promise.allSettled(work).then(() => true),
    new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
  ])
}

/**
 * Whether what a brief is built from has caught up: every connector was read to the end after
 * `since`, and nothing it brought in still waits to be extracted. A connector the gate has not
 * pinned, or holds back until its next retry, is not waited for: no run will read it soon. A run
 * that failed is waited for again, since the first run after a wake often starts before the network,
 * and one that failed on this Mac even while it is held back: it is tried again within the minute.
 */
export function briefInputsReady(
  inputs: BriefInputs
): (since: Date) => Promise<boolean> {
  const now = inputs.now ?? Date.now
  return async (since) => {
    if (!(await allSettled(inputs.work()))) return false
    const synced = new Set(
      inputs
        .syncStatus()
        .filter(
          (row) =>
            row.outcome === "synced" && Date.parse(row.at) >= since.getTime()
        )
        .map((row) => row.name)
    )
    const missing = inputs.connectors.filter((name) => !synced.has(name))
    if (missing.length === 0) return true
    let health: Awaited<ReturnType<ConnectorHealthReader["getConnectorHealth"]>>
    try {
      health = await inputs.gate.getConnectorHealth()
    } catch {
      // The gate is still starting, so no sync has run either; the syncs log it.
      return false
    }
    return !missing.some((name) => {
      const record = health.find((connector) => connector.name === name)
      return (
        record !== undefined &&
        (failedOnThisMac(record) ||
          connectorProbeDue(
            {
              health: record.health,
              consecutiveFailures: record.consecutiveFailures,
              ...(record.nextAttemptAt === undefined
                ? {}
                : { nextAttemptAt: Date.parse(record.nextAttemptAt) }),
            },
            now()
          ))
      )
    })
  }
}
