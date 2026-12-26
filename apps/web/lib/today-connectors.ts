import type { SetupActionView } from "@eido/schemas"
import {
  connectorTrouble,
  connectorWorks,
  macOffline,
  unreachable,
} from "@/lib/connector-trouble"
import {
  catalogRows,
  CONNECTOR_CATALOG,
  displayName,
  isSetUp,
  sessionUnavailable,
  type CatalogRow,
  type Connector,
} from "@/lib/connectors"
import { openHref, type SetupProblem } from "@/lib/setup/setup"
import { thingHref } from "@/lib/things"

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

export type ConnectorRow = {
  name: string
  /** Solid while it works, waits or stopped until the owner acts, hollow while it is paused or off. */
  mark: "so" | "waits" | "stopped" | "past"
  /** The status in words, so health is never conveyed by colour alone. */
  status: string
  /** The secondary text: the last sync, or what is wrong and what it means. */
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

/** Where a connector is put right: the card that does it, else the one that sets it up. */
const repairHref = (id: string, fix: SetupActionView | undefined): string =>
  (fix?.kind === "open" ? openHref(fix) : undefined) ??
  CONNECTOR_CATALOG.find((entry) => entry.id === id)?.setup?.href ??
  thingHref("connections", { connector: id })

/** One Connectors row from the gate's connector state; text is composed from its fields only. */
export function connectorRow(
  connector: Connector,
  problems: readonly SetupProblem[],
  now: Date
): ConnectorRow {
  const name = displayName(connector.name)
  const trouble = connectorTrouble(connector, problems, now)
  if (trouble !== null) {
    const { why, needsOwner, fix, nextTry } = trouble
    const works = connectorWorks(connector)
    return {
      name,
      mark: works ? "waits" : needsOwner ? "stopped" : "past",
      status: works ? "Waits for you" : needsOwner ? "Stopped" : "Paused",
      detail: [why, nextTry === undefined ? undefined : `Next try ${nextTry}.`]
        .filter((part) => part !== undefined)
        .join(" "),
      action:
        fix === undefined
          ? null
          : { label: fix.label, href: repairHref(connector.name, fix) },
    }
  }
  return {
    name,
    mark: "so",
    status: "Works",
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
  problems: readonly SetupProblem[],
  now: Date
): CatalogConnectorRow[] {
  const offline = macOffline(reported)
  return catalogRows(reported).map((row: CatalogRow) =>
    isSetUp(row.connector)
      ? {
          ...connectorRow(row.connector, problems, now),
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
export function connectorSummary(connectors: readonly Connector[]): string {
  const connected = connectors.filter(isSetUp)
  if (connected.length === 0) return "Nothing is connected yet."
  const working = connected.filter(connectorWorks)
  return `${working.length} of ${connected.length} working`
}

/** Said once for everything that reads only while someone is signed in on the Mac. */
const SIGNED_OUT = "Your Mac is signed out. Sign in there, and eido goes on."

export type StoppedConnections = {
  /** "Gmail", or "Things and Messages" when one thing stopped both. */
  names: string
  why: string | undefined
  /** Opens it, or the list of connections when there are several. */
  href: string
}

/**
 * The connections that stay stopped until the owner does something. Those stopped by the same
 * thing, like everything behind a signed-out Mac, are one.
 */
export function stoppedConnections(
  connectors: readonly Connector[],
  problems: readonly SetupProblem[]
): StoppedConnections[] {
  const byReason = new Map<
    string | undefined,
    { name: string; href: string }[]
  >()
  for (const connector of connectors) {
    const trouble = connectorTrouble(connector, problems, new Date(0))
    if (trouble?.needsOwner !== true || connectorWorks(connector)) continue
    const why = sessionUnavailable(connector) ? SIGNED_OUT : trouble.why
    const { name } = connector
    byReason.set(why, [
      ...(byReason.get(why) ?? []),
      { name: displayName(name), href: repairHref(name, trouble.fix) },
    ])
  }
  return [...byReason].map(([why, stopped]) => {
    const [first] = stopped
    return {
      names: new Intl.ListFormat("en-US").format(
        stopped.map(({ name }) => name)
      ),
      why,
      href:
        first !== undefined && stopped.length === 1
          ? first.href
          : thingHref("connections"),
    }
  })
}
