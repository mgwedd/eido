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

/** Connectors the gate reads from an app on this Mac over a socket, not over the internet. */
const APPS_ON_THIS_MAC: ReadonlySet<string> = new Set(["proton-mail"])

/**
 * Whether a connector's last read failed before it left this Mac: no internet, or Proton Bridge not
 * answering. No service counted it, so it is worth trying again as soon as the gate allows.
 */
export function failedOnThisMac(
  record: GateConnectorHealth["connectors"][number]
): boolean {
  return (
    record.lastError === "unreachable" ||
    (record.lastError === "handshake_failed" &&
      APPS_ON_THIS_MAC.has(record.name))
  )
}

/** When the gate allows the next read of `name`, if its last one failed on this Mac. */
export async function macRetryAt(
  gate: ConnectorHealthReader,
  name: string
): Promise<number | undefined> {
  const record = (await gate.getConnectorHealth()).find(
    (connector) => connector.name === name
  )
  return record?.nextAttemptAt === undefined || !failedOnThisMac(record)
    ? undefined
    : Date.parse(record.nextAttemptAt)
}

export type HealthAwareSyncResult<T> =
  { status: "skipped" } | { status: "synced"; result: T }

/** `off` is called, before the run is skipped, when the gate has no such connector. */
export type HealthAwareSyncRunner = <T>(
  name: string,
  sync: () => Promise<T>,
  off?: () => Promise<void>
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
    sync: () => Promise<T>,
    off?: () => Promise<void>
  ): Promise<HealthAwareSyncResult<T>> => {
    if (inFlight.has(name)) return { status: "skipped" }
    inFlight.add(name)
    try {
      const record = (await gate.getConnectorHealth()).find(
        (connector) => connector.name === name
      )
      // No record: the gate has not pinned this connector, so every read would be refused.
      if (record === undefined) {
        await off?.()
        return { status: "skipped" }
      }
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
