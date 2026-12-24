import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiConnectorSyncStatus,
  validateGateConnectorSettings,
  type CoreApiConnectorSyncStatus,
  type GateConnectorSettings,
} from "@eido/schemas"

export type Connector = GateConnectorSettings["connectors"][number]
export type Health = Connector["health"]

export const CONNECTORS_URL = "/api/gate/connector-settings"

/** Where a connector is set up: its card on the Admin connectors page. */
export type ConnectorSetup = {
  href: string
  /** The action's label once the gate reports the connector: Local folders are managed, the rest reconnected. */
  connectedLabel: "Reconnect" | "Manage"
}

export type CatalogEntry = {
  /** The name the gate uses for the connector. */
  id: string
  name: string
  /** Null where nothing in the web app connects it (Messages: the reader's Full Disk Access is granted on the Mac). */
  setup: ConnectorSetup | null
}

/** The anchor id of a connector's card on `/admin/connectors`. */
export function connectorAnchor(id: string): string {
  return `connector-${id}`
}

const adminSetup = (
  id: string,
  connectedLabel: ConnectorSetup["connectedLabel"] = "Reconnect"
): ConnectorSetup => ({
  href: `/admin/connectors#${connectorAnchor(id)}`,
  connectedLabel,
})

/**
 * Every built-in connector, in the order the Connectors page lists them. The gate reports only the
 * connectors already pinned, so this list is what makes the rest reachable. Proton Mail and
 * Proton Calendar share Bridge, so they share its card.
 */
export const CONNECTOR_CATALOG: readonly CatalogEntry[] = [
  { id: "gmail", name: "Gmail", setup: adminSetup("gmail") },
  { id: "drive", name: "Drive", setup: adminSetup("drive") },
  {
    id: "proton-mail",
    name: "Proton Mail (Bridge)",
    setup: adminSetup("proton-mail"),
  },
  {
    id: "proton-calendar",
    name: "Proton Calendar (invitations via Bridge)",
    setup: adminSetup("proton-mail"),
  },
  { id: "simplefin", name: "SimpleFIN", setup: adminSetup("simplefin") },
  { id: "files", name: "Local folders", setup: adminSetup("files", "Manage") },
  { id: "things", name: "Things", setup: adminSetup("things") },
  {
    id: "apple-eventkit",
    name: "Apple Calendar & Reminders",
    setup: adminSetup("apple-eventkit"),
  },
  { id: "messages", name: "Messages", setup: null },
]

/** Display names for the built-in connectors; any other name is shown as sent. */
const DISPLAY_NAMES: Readonly<Record<string, string>> = Object.fromEntries(
  CONNECTOR_CATALOG.map((entry) => [entry.id, entry.name])
)

/** Proton Mail and Proton Calendar both go through Proton Bridge, so they share its health. */
const BRIDGE_CONNECTORS: readonly string[] = ["proton-mail", "proton-calendar"]

export function displayName(name: string): string {
  return DISPLAY_NAMES[name] ?? name
}

/** The mail connectors eido can send from, and what their account is called beside its address. */
const MAIL_NAMES: Readonly<Record<string, string>> = {
  gmail: "Gmail",
  "proton-mail": "Proton Mail",
}

/** True for a connector eido can send email from. */
export const sendsMail = (name: string): boolean =>
  Object.hasOwn(MAIL_NAMES, name)

/** "owner@example.com (Gmail)": the account an email is sent from. */
export function mailAccountLabel(
  connector: string | undefined,
  address: string | undefined
): string {
  const name =
    connector === undefined
      ? undefined
      : sendsMail(connector)
        ? MAIL_NAMES[connector]
        : displayName(connector)
  if (address === undefined) return name ?? ""
  return name === undefined ? address : `${address} (${name})`
}

/** One line of the catalog merged with what the gate reports; `connector` is absent when the gate has no row. */
export type CatalogRow = CatalogEntry & { connector: Connector | undefined }

/**
 * Every catalog entry in catalog order, each with the gate's row for it, then any connector the
 * gate reports that the catalog does not know, as sent.
 */
export function catalogRows(reported: readonly Connector[]): CatalogRow[] {
  const known = new Set(CONNECTOR_CATALOG.map((entry) => entry.id))
  return [
    ...CONNECTOR_CATALOG.map((entry) => ({
      ...entry,
      connector: reported.find((c) => c.name === entry.id),
    })),
    ...reported
      .filter((c) => !known.has(c.name))
      .map((c) => ({
        id: c.name,
        name: displayName(c.name),
        setup: null,
        connector: c,
      })),
  ]
}

/** True when the gate reports a session-bound connector as unreachable while the owner is signed out on the Mac. */
export function sessionUnavailable(connector: Connector): boolean {
  return connector.enabled && connector.unavailable === "session_unavailable"
}

export function healthLabel(connector: Connector): string {
  if (!connector.enabled) return "Disabled"
  if (sessionUnavailable(connector)) return "Unavailable"
  return connector.health === "healthy" ? "Healthy" : "Paused"
}

/** The breaker follows the gate's health: healthy is closed, degraded backs off, open refuses reads. */
export function breakerLabel(health: Health): string {
  return { healthy: "Closed", degraded: "Backing off", open: "Open" }[health]
}

/** "Oct 18, 2026" in the viewer's locale and time zone. */
export function formatDate(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(
    new Date(iso)
  )
}

/** "Oct 18, 2026, 10:14 AM" in the viewer's locale and time zone. */
export function formatDateTime(iso: string): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(iso))
}

/**
 * The time a gate answer describes, for telling a coming retry from a past one by the gate's own
 * clock. An answer without one counts as old, so a retry is then shown with its date.
 */
export function statusTime(asOf: string | undefined): Date {
  return new Date(asOf ?? 0)
}

export type DriftedConnector = Connector & {
  drift: NonNullable<Connector["drift"]>
}

/** A connector that is on and works, whose newer setup waits for the owner's signature. */
export type UpdatableConnector = Connector & {
  update: NonNullable<Connector["update"]>
}

/** True when eido could do more, or something else, with a connector once the owner signs for it. */
export function awaitsUpdate(
  connector: Connector
): connector is UpdatableConnector {
  return connector.enabled && connector.update !== undefined
}

/** True when the gate disabled the connector because its tool manifest drifted. */
export function disabledByDrift(
  connector: Connector
): connector is DriftedConnector {
  return !connector.enabled && connector.drift !== undefined
}

/**
 * Whether connecting again would replace something. The gate keeps a connector's row after its
 * credential is removed, so a row alone does not mean connected; when the gate cannot say
 * (`credentialStored` absent), a row counts, so nothing is replaced unasked.
 */
export function isSetUp(
  connector: Connector | undefined
): connector is Connector {
  return connector !== undefined && connector.credentialStored !== false
}

/** How a connector's card reads: `ok` works, `warn` is set up but needs attention, `off` is not in use. */
export function connectionStatus(connector: Connector | undefined): {
  tone: "ok" | "warn" | "off"
  label: string
} {
  if (!isSetUp(connector)) return { tone: "off", label: "Not connected" }
  if (disabledByDrift(connector)) return { tone: "warn", label: "Needs review" }
  const label = healthLabel(connector)
  if (label === "Healthy") return { tone: "ok", label: "Connected" }
  return { tone: connector.enabled ? "warn" : "off", label }
}

export type BridgeNotice = {
  /** Heading sentence, for example "Proton Bridge is paused." */
  title: string
  detail: string
}

/**
 * The shared Bridge notice: shown when any connector that reads through Bridge is not
 * healthy. It names Proton Calendar only when the gate reports a calendar row.
 */
export function bridgeNotice(
  connectors: readonly Connector[]
): BridgeNotice | null {
  const bridge = connectors.filter(
    (c) => c.enabled && BRIDGE_CONNECTORS.includes(c.name)
  )
  if (!bridge.some((c) => c.health !== "healthy")) return null
  const hasCalendar = bridge.some((c) => c.name === "proton-calendar")
  return {
    title: "Proton Bridge is paused.",
    detail: hasCalendar
      ? "Proton Mail and Proton Calendar invitations wait."
      : "Proton Mail waits.",
  }
}

/** "A, B and C come back when you sign in on the Mac."; null when no connector waits on the session. */
export function sessionNotice(connectors: readonly Connector[]): string | null {
  const names = connectors
    .filter(sessionUnavailable)
    .map((c) => displayName(c.name))
  const last = names.at(-1)
  if (last === undefined) return null
  if (names.length === 1)
    return `${last} comes back when you sign in on the Mac.`
  return `${names.slice(0, -1).join(", ")} and ${last} come back when you sign in on the Mac.`
}

/** True for the calendar row while Bridge is not healthy: invitations wait. */
export function invitationsWait(connector: Connector): boolean {
  return (
    connector.enabled &&
    connector.name === "proton-calendar" &&
    connector.health !== "healthy"
  )
}

export type ConnectorsLoad =
  | {
      status: "ready"
      connectors: Connector[]
      asOf?: string
      googleRedirectUri?: string
      googleTargets?: GateConnectorSettings["googleTargets"]
      messagesReader?: GateConnectorSettings["messagesReader"]
    }
  | { status: "offline" }
  | { status: "unauthenticated" }
  | { status: "error" }

/**
 * Reads connector status through the gate; `asOf` is the gate's own data time, absent when
 * the gate sent none. The response is never stored on the device
 * (`connector-settings` is sensitive): a network failure is "offline" and carries no data;
 * any other failure is an error.
 */
export async function loadConnectors(
  signal: AbortSignal
): Promise<ConnectorsLoad> {
  try {
    const response = await tracedFetch(CONNECTORS_URL, {
      cache: "no-store",
      signal,
    })
    if (response.status === 401) return { status: "unauthenticated" }
    if (!response.ok) return { status: "error" }
    const parsed = validateGateConnectorSettings(await response.json())
    if (!parsed.ok) return { status: "error" }
    return {
      status: "ready",
      connectors: parsed.value.connectors,
      ...(parsed.value.asOf === undefined ? {} : { asOf: parsed.value.asOf }),
      ...(parsed.value.googleRedirectUri === undefined
        ? {}
        : { googleRedirectUri: parsed.value.googleRedirectUri }),
      ...(parsed.value.googleTargets === undefined
        ? {}
        : { googleTargets: parsed.value.googleTargets }),
      ...(parsed.value.messagesReader === undefined
        ? {}
        : { messagesReader: parsed.value.messagesReader }),
    }
  } catch (error) {
    // An aborted read is ignored by the caller; a TypeError is fetch's network failure.
    if (!signal.aborted && error instanceof TypeError)
      return { status: "offline" }
    return { status: "error" }
  }
}

export const SYNC_STATUS_URL = "/api/core/connectors/sync-status"

/** Core's last sync outcome for one connector, named as the gate names it. */
export type SyncOutcome = CoreApiConnectorSyncStatus["connectors"][number]

/** Core's last sync outcome for each connector it has synced since it started. */
export type SyncStatus = readonly SyncOutcome[]

/**
 * Reads core's last sync outcomes. Core being unreachable or answering anything but the schema
 * leaves the list empty, so the gate's status still shows and no outcome is claimed.
 */
export async function loadSyncStatus(signal: AbortSignal): Promise<SyncStatus> {
  try {
    const response = await tracedFetch(SYNC_STATUS_URL, {
      cache: "no-store",
      signal,
    })
    if (!response.ok) return []
    const parsed = validateCoreApiConnectorSyncStatus(await response.json())
    return parsed.ok ? parsed.value.connectors : []
  } catch {
    return []
  }
}

/** What a failed sync reads as on the card, by the fixed code core reports. */
export function syncFailureMessage(
  reason: Extract<SyncOutcome, { outcome: "failed" }>["reason"]
): string {
  return {
    entity_required: "No entity for this account",
    run_failed: "Last sync failed",
  }[reason]
}
