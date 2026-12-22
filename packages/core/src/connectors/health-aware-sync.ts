import type { GateConnectorHealth } from "@eido/schemas"
import { connectorProbeDue } from "./health"
import type { ConnectorHealthState } from "./health"

/** Read-only view of gate-owned connector state. Core never opens the control database. */
export type ConnectorHealthReader = {
  getConnectorHealth: () => Promise<GateConnectorHealth["connectors"]>
}

/** Today's requests and the daily limit the gate reports for `name`; undefined when it reports none. */
export async function dailyRequests(
  gate: ConnectorHealthReader,
  name: string
): Promise<{ used: number; limit: number } | undefined> {
  const record = (await gate.getConnectorHealth()).find(
    (connector) => connector.name === name
  )
  return record?.requestsToday === undefined ||
    record.requestLimit === undefined
    ? undefined
    : { used: record.requestsToday, limit: record.requestLimit }
}

/** Whether the gate has sent every request it allows `name` today; it refuses the rest until midnight. */
export async function dailyBudgetSpent(
  gate: ConnectorHealthReader,
  name: string
): Promise<boolean> {
  const today = await dailyRequests(gate, name)
  return today !== undefined && today.used >= today.limit
}

export type HealthAwareSyncResult<T> =
  { status: "skipped" } | { status: "synced"; result: T }

export type HealthAwareSyncRunner = <T>(
  name: string,
  sync: () => Promise<T>
) => Promise<HealthAwareSyncResult<T>>

/**
 * Wraps sync callbacks with a gate health check. Open connectors wait until their persisted retry
 * deadline; once due, their first real upstream read is the gate's atomic half-open probe. A
 * per-connector in-flight set prevents overlapping jobs without blocking other connectors.
 */
export function createHealthAwareSync(
  gate: ConnectorHealthReader,
  now: () => number = Date.now
): HealthAwareSyncRunner {
  const inFlight = new Set<string>()
  return async <T>(
    name: string,
    sync: () => Promise<T>
  ): Promise<HealthAwareSyncResult<T>> => {
    if (inFlight.has(name)) return { status: "skipped" }
    inFlight.add(name)
    try {
      const record = (await gate.getConnectorHealth()).find(
        (connector) => connector.name === name
      )
      // No record: the gate has not pinned this connector, so every read would be refused.
      if (record === undefined) return { status: "skipped" }
      const state: ConnectorHealthState = {
        health: record.health,
        consecutiveFailures: record.consecutiveFailures,
        ...(record.nextAttemptAt === undefined
          ? {}
          : { nextAttemptAt: Date.parse(record.nextAttemptAt) }),
        ...(record.lastError === undefined
          ? {}
          : { lastError: record.lastError }),
      }
      if (!connectorProbeDue(state, now())) return { status: "skipped" }
      return { status: "synced", result: await sync() }
    } finally {
      inFlight.delete(name)
    }
  }
}

const runners = new WeakMap<ConnectorHealthReader, HealthAwareSyncRunner>()

/** A shared per-gate runner used by the connector convenience wrappers. */
export function healthAwareSyncRunner(
  gate: ConnectorHealthReader
): HealthAwareSyncRunner {
  let runner = runners.get(gate)
  if (runner === undefined) {
    runner = createHealthAwareSync(gate)
    runners.set(gate, runner)
  }
  return runner
}
