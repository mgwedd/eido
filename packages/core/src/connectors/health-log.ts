import type { GateConnectorHealth, Logger } from "@eido/schemas"

type ConnectorHealthRecord = GateConnectorHealth["connectors"][number]

/** What a log record says about a connector: the gate's health, or that its session is gone. */
export type ConnectorHealthLabel =
  ConnectorHealthRecord["health"] | "unavailable" | "unknown"

const LOGGED_EVENT = "connector_health_changed"

function labelOf(record: ConnectorHealthRecord): ConnectorHealthLabel {
  return record.unavailable === undefined ? record.health : "unavailable"
}

/**
 * Logs `connector_health_changed` (#1178) when a connector's health differs from the last
 * projection this process saw: one record with `connector`, `from`, `to` and `reason`, and
 * nothing for an unchanged poll. The first projection that shows a connector healthy logs
 * nothing; one that shows it unhealthy logs `from: "unknown"`, since core restarted into it.
 * `reason` is the gate's `lastError` through the logger's redactor, or `recovered` once healthy.
 */
export function createConnectorHealthLogger(log: Logger) {
  const seen = new Map<string, ConnectorHealthLabel>()
  return (connectors: GateConnectorHealth["connectors"]): void => {
    for (const record of connectors) {
      const to = labelOf(record)
      const from = seen.get(record.name) ?? "unknown"
      seen.set(record.name, to)
      if (from === to || (from === "unknown" && to === "healthy")) continue
      log(
        LOGGED_EVENT,
        {
          connector: record.name,
          from,
          to,
          reason: to === "healthy" ? "recovered" : (record.lastError ?? "none"),
        },
        to === "healthy" ? "info" : "warn"
      )
    }
  }
}

/**
 * `getConnectorHealth` that shows each projection it reads to `observe`. Readers that share one
 * `createConnectorHealthLogger` log a change once between them.
 */
export function withHealthChangeLog(
  getConnectorHealth: () => Promise<GateConnectorHealth["connectors"]>,
  observe: (connectors: GateConnectorHealth["connectors"]) => void
): () => Promise<GateConnectorHealth["connectors"]> {
  return async () => {
    const connectors = await getConnectorHealth()
    observe(connectors)
    return connectors
  }
}
