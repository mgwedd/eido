import {
  connectorProblem,
  macOffline,
  unreachable,
} from "@/lib/connector-problem"
import {
  catalogRows,
  displayName,
  healthLabel,
  isSetUp,
  type CatalogRow,
  type Connector,
} from "@/lib/connectors"
import { thingHref } from "@/lib/things"

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

export type ConnectorRow = {
  name: string
  /** Solid while it works, stopped while it does not, hollow while it is off or not connected. */
  mark: "so" | "stopped" | "past"
  /** The status in words, so health is never conveyed by colour alone. */
  status: string
  /** The secondary text: the last sync, or why it is not working and what fixes it. */
  detail: string
  /** What the owner can do about it here, and where; null when nothing here helps. */
  action: { label: string; href: string } | null
}

export type CatalogConnectorRow = ConnectorRow & { id: string }

/** The largest whole unit of a span: "less than a minute", "4 min", "22 h", "2 d". */
function span(ms: number): string {
  if (ms < MINUTE_MS) return "less than a minute"
  if (ms < HOUR_MS) return `${Math.floor(ms / MINUTE_MS)} min`
  if (ms < DAY_MS) return `${Math.floor(ms / HOUR_MS)} h`
  return `${Math.floor(ms / DAY_MS)} d`
}

/** "Synced 4 min ago". */
export function formatSynced(iso: string, now: Date): string {
  const elapsed = Math.max(0, now.getTime() - new Date(iso).getTime())
  return elapsed < MINUTE_MS ? "Synced just now" : `Synced ${span(elapsed)} ago`
}

/** One Connectors row from the gate's connector state; text is composed from its fields only. */
export function connectorRow(connector: Connector, now: Date): ConnectorRow {
  const name = displayName(connector.name)
  const problem = connectorProblem(connector, now)
  if (problem !== null)
    return {
      name,
      mark: connector.enabled || problem.needsOwner ? "stopped" : "past",
      status: healthLabel(connector),
      detail: `${problem.why} ${problem.step}`,
      action:
        problem.href === undefined || problem.linkLabel === undefined
          ? null
          : { label: problem.linkLabel, href: problem.href },
    }
  return {
    name,
    mark: "so",
    status: "Healthy",
    detail: connector.lastSuccessAt
      ? formatSynced(connector.lastSuccessAt, now)
      : "Not synced yet",
    action: null,
  }
}

/**
 * One row per built-in connector, in catalog order: the gate's state where it is connected, else
 * "Not connected" with the way to set it up. While the Mac is offline the card says so once, so the
 * rows it explains carry no reason of their own.
 */
export function catalogConnectorRows(
  reported: readonly Connector[],
  now: Date
): CatalogConnectorRow[] {
  const offline = macOffline(reported)
  return catalogRows(reported).map((row: CatalogRow) =>
    isSetUp(row.connector)
      ? {
          ...connectorRow(row.connector, now),
          ...(offline && unreachable(row.connector) ? { detail: "" } : {}),
          id: row.id,
        }
      : {
          id: row.id,
          name: row.name,
          mark: "past",
          status: "Not connected",
          detail: "",
          action:
            row.setup === null
              ? null
              : { label: "Connect", href: row.setup.href },
        }
  )
}

/** "3 of 4 working"; counts come from the rows the gate sent. */
export function connectorSummary(
  connectors: readonly Connector[],
  now: Date
): string {
  const connected = connectors.filter(isSetUp)
  if (connected.length === 0) return "Nothing is connected yet."
  const working = connected.filter((c) => connectorProblem(c, now) === null)
  return `${working.length} of ${connected.length} working`
}

export type StoppedConnections = {
  /** "Gmail", or "Things and Messages" when one thing stopped both. */
  names: string
  why: string
  /** Opens it, or the list of connections when there are several. */
  href: string
}

/**
 * The connections that stay stopped until the owner does something. Those stopped by the same
 * thing, like everything behind a signed-out Mac, are one.
 */
export function stoppedConnections(
  connectors: readonly Connector[],
  now: Date
): StoppedConnections[] {
  const byReason = new Map<string, { names: string[]; href: string }>()
  for (const connector of connectors) {
    const problem = connectorProblem(connector, now)
    if (problem?.needsOwner !== true) continue
    const names = byReason.get(problem.why)?.names ?? []
    byReason.set(problem.why, {
      names: [...names, displayName(connector.name)],
      href:
        names.length > 0
          ? thingHref("connections")
          : (problem.href ??
            thingHref("connections", { connector: connector.name })),
    })
  }
  return [...byReason].map(([why, { names, href }]) => ({
    names: new Intl.ListFormat("en-US").format(names),
    why,
    href,
  }))
}
