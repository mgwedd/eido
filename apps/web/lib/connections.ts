import type {
  GateFileRoots,
  GatePassView,
  GateProtonDriveView,
} from "@eido/schemas"
import {
  connectorProblem,
  macOffline,
  unreachable,
} from "@/lib/connector-problem"
import {
  awaitsUpdate,
  catalogRows,
  isSetUp,
  statusTime,
  syncFailureMessage,
  type Connector,
  type ConnectorsLoad,
  type SyncStatus,
} from "@/lib/connectors"
import type { ViewLoad } from "@/lib/owner-settings"
import {
  MANAGERS,
  commandProblem,
  expiryNote,
  managerOf,
} from "@/lib/password-manager"
import { formatTime } from "@/lib/simplefin-sync"

/**
 * How a connection stands: `so` works, `waits` works or would once the owner decides something,
 * `stopped` does not work now, `none` is not connected.
 */
export type ConnectionMark = "so" | "waits" | "stopped" | "none"

type Standing = {
  mark: ConnectionMark
  /** It stays as it is until the owner acts. Always false for `so` and `none`. */
  needsYou: boolean
  /** The word or time under its name in the graph. */
  status: string
  /** What is wrong and what fixes it, in plain words. */
  why?: string
}

/** One node of the graph: a service, whatever number of gate connectors read it. */
export type Connection = Standing & {
  id: string
  name: string
  /** The gate's rows behind it that are set up, in catalog order. */
  connectors: readonly Connector[]
  /** When it last worked, where the gate says so. */
  lastWorkedAt?: string
}

/** What the connections are read from. */
export type ConnectionsData = {
  gate: Extract<ConnectorsLoad, { status: "ready" }>
  sync: SyncStatus
  /** The signed folders, or null when they could not be read. */
  roots: GateFileRoots["roots"] | null
  pass: ViewLoad<GatePassView>
  drive: ViewLoad<GateProtonDriveView>
}

export const PASS_CONNECTION = "password-manager"
export const PROTON_DRIVE_CONNECTION = "proton-drive"

/** The gate's connectors that share one node. Proton Calendar signs in with Proton Mail's password. */
const SHARED: Readonly<Record<string, string>> = {
  "proton-calendar": "proton-mail",
}

/** Short names for the graph. A connector that is not here goes by the name the gate gave. */
const NAMES: Readonly<Record<string, string>> = {
  gmail: "Gmail",
  drive: "Google Drive",
  "proton-mail": "Proton Mail",
  simplefin: "Bank",
  files: "Folders",
  things: "Things",
  "apple-eventkit": "Calendar",
  messages: "Messages",
}

/** The node that stands for a connector or a connection's own id. */
const connectionId = (name: string): string => SHARED[name] ?? name

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString()

/** "9:41 AM" for today, "Dec 22" for any other day. */
export function shortTime(iso: string, now: Date): string {
  const at = new Date(iso)
  return sameDay(at, now)
    ? formatTime(iso)
    : new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
      }).format(at)
}

const NOT_CONNECTED: Standing = {
  mark: "none",
  needsYou: false,
  status: "Not connected",
}

const stopped = (why: string | undefined, needsYou: boolean): Standing => ({
  mark: "stopped",
  needsYou,
  status: needsYou ? "Stopped" : "Paused",
  ...(why === undefined ? {} : { why }),
})

const waits = (why?: string): Standing => ({
  mark: "waits",
  needsYou: true,
  status: "Waits for you",
  ...(why === undefined ? {} : { why }),
})

const works = (status: string): Standing => ({
  mark: "so",
  needsYou: false,
  status,
})

/** Why Messages is not read, by what the gate's reader answers; ready says nothing. */
const MESSAGES_REASONS: Readonly<
  Record<NonNullable<ConnectionsData["gate"]["messagesReader"]>, string>
> = {
  not_configured:
    "The gate has no Messages reader (EIDO_MESSAGES_READER_SOCKET is not set on the Mac).",
  unreachable: "The Messages reader on the Mac is not answering.",
  no_full_disk_access:
    "The Messages reader has no Full Disk Access. Grant it on the Mac in System Settings › Privacy & Security.",
  ready: "",
}

/** How one connector stands, from the gate's row and core's last sync. */
function connectorStanding(
  connector: Connector,
  { gate, sync }: ConnectionsData,
  now: Date,
  offline: boolean
): Standing {
  const problem = connectorProblem(connector, now)
  if (problem !== null)
    // The line above the graph already says that the Mac is offline.
    return offline && unreachable(connector)
      ? stopped(undefined, false)
      : stopped(`${problem.why} ${problem.step}`, problem.needsOwner)
  if (
    connector.name === "messages" &&
    gate.messagesReader !== undefined &&
    gate.messagesReader !== "ready"
  )
    return stopped(
      MESSAGES_REASONS[gate.messagesReader],
      gate.messagesReader === "no_full_disk_access"
    )
  if (awaitsUpdate(connector)) return waits()
  const last = sync.find((outcome) => outcome.name === connector.name)
  if (last?.outcome === "failed")
    return last.reason === "entity_required"
      ? waits(syncFailureMessage(last.reason))
      : stopped(syncFailureMessage(last.reason), false)
  return works(
    connector.lastSuccessAt === undefined
      ? "Working"
      : shortTime(connector.lastSuccessAt, now)
  )
}

/** Lower comes first: what needs the owner, then what is paused, then what works. */
function urgency({ mark, needsYou }: Standing): number {
  if (mark === "stopped") return needsYou ? 0 : 2
  return { waits: 1, so: 3, none: 4 }[mark]
}

const count = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`

function passStanding(load: ConnectionsData["pass"], now: Date): Standing {
  if (load.status !== "ready")
    return stopped(
      "The password manager could not be read from the gate.",
      false
    )
  const { tokenSet, verified, commands, settings } = load.view
  if (!verified)
    return stopped(
      "The stored settings could not be verified. Sign them again.",
      true
    )
  if (!tokenSet) return NOT_CONNECTED
  const manager = managerOf(settings)
  const problem = commandProblem(manager, commands[manager])
  if (problem !== undefined) return stopped(problem, true)
  const expiry = expiryNote(manager, settings.tokenExpiresOn, now.getTime())
  if (expiry.urgent)
    return settings.tokenExpiresOn !== undefined &&
      settings.tokenExpiresOn < now.toISOString().slice(0, 10)
      ? stopped(expiry.text, true)
      : waits(expiry.text)
  return works(count(settings.keys.length, "key", "keys"))
}

/** The manager eido reads by its own name, once one is connected. */
const passName = (load: ConnectionsData["pass"]): string =>
  load.status === "ready" && load.view.tokenSet
    ? MANAGERS[managerOf(load.view.settings)].name
    : "Password manager"

function driveStanding(load: ConnectionsData["drive"]): Standing {
  if (load.status !== "ready")
    return stopped("Proton Drive could not be read from the gate.", false)
  const { verified, settings, locked } = load.view
  if (!verified)
    return stopped(
      "The stored folders could not be verified. Add them again.",
      true
    )
  if (settings.folders.length === 0) return NOT_CONNECTED
  if (locked.length > 0)
    return stopped(
      `${count(locked.length, "folder has", "folders have")} no link. Remove and add again.`,
      true
    )
  return works(count(settings.folders.length, "folder", "folders"))
}

/** What a service with no connector set up, or nothing to read, says. */
function notConnected(id: string, { gate }: ConnectionsData): Standing {
  const why =
    id === "messages" && gate.messagesReader !== undefined
      ? MESSAGES_REASONS[gate.messagesReader]
      : ""
  return why === "" ? NOT_CONNECTED : { ...NOT_CONNECTED, why }
}

/**
 * Every connection there is or could be, always in the same order: the built-in ones, Proton's two,
 * then any the gate reports that this app does not know.
 */
export function connectionsFrom(
  data: ConnectionsData,
  today: Date
): Connection[] {
  const now = statusTime(data.gate.asOf)
  const offline = macOffline(data.gate.connectors)
  const nodes = new Map<string, Connector[]>()
  const unknown = new Map<string, Connector[]>()
  for (const row of catalogRows(data.gate.connectors)) {
    const id = connectionId(row.id)
    const list = NAMES[id] === undefined ? unknown : nodes
    const members = list.get(id) ?? []
    if (isSetUp(row.connector)) members.push(row.connector)
    list.set(id, members)
  }
  const node = ([id, connectors]: [string, Connector[]]): Connection => {
    const standing =
      connectors
        .map((connector) => connectorStanding(connector, data, now, offline))
        .sort((a, b) => urgency(a) - urgency(b))[0] ?? notConnected(id, data)
    const lastWorkedAt = connectors
      .flatMap(({ lastSuccessAt }) => lastSuccessAt ?? [])
      .sort()
      .at(-1)
    const empty = id === "files" && data.roots?.length === 0
    return {
      ...(empty && standing.mark === "so"
        ? { ...NOT_CONNECTED, status: "No folders" }
        : standing),
      id,
      name: NAMES[id] ?? id,
      connectors,
      ...(lastWorkedAt === undefined ? {} : { lastWorkedAt }),
    }
  }
  return [
    ...[...nodes].map(node),
    {
      ...passStanding(data.pass, today),
      id: PASS_CONNECTION,
      name: passName(data.pass),
      connectors: [],
    },
    {
      ...driveStanding(data.drive),
      id: PROTON_DRIVE_CONNECTION,
      name: "Proton Drive",
      connectors: [],
    },
    ...[...unknown].map(node),
  ]
}

/** The connection to show first: the one asked for, else what most needs the owner. */
export function firstChosen(
  connections: readonly Connection[],
  asked: string | undefined
): string | undefined {
  const wanted = asked === undefined ? undefined : connectionId(asked)
  return (
    connections.find(({ id }) => id === wanted) ??
    [...connections].sort((a, b) => urgency(a) - urgency(b))[0]
  )?.id
}

/** How many connections work, wait and have stopped, for whoever cannot see the lines. */
export function countLine(connections: readonly Connection[]): string {
  const of = (mark: ConnectionMark) =>
    connections.filter((connection) => connection.mark === mark).length
  const waiting = of("waits")
  return [
    `${String(of("so"))} of ${String(connections.length)} connected`,
    ...(waiting === 0
      ? []
      : [`${String(waiting)} ${waiting === 1 ? "waits" : "wait"} for you`]),
    ...(of("stopped") === 0 ? [] : [`${String(of("stopped"))} stopped`]),
  ].join(", ")
}

/**
 * The connections a short card shows, in their usual order: the chosen one, what needs the owner,
 * then the connected ones, then the rest, up to `limit`.
 */
export function shortList(
  connections: readonly Connection[],
  chosen: string | undefined,
  limit: number
): Connection[] {
  const kept = new Set(
    [...connections]
      .sort(
        (a, b) =>
          Number(b.id === chosen) - Number(a.id === chosen) ||
          urgency(a) - urgency(b)
      )
      .slice(0, limit)
      .map(({ id }) => id)
  )
  return connections.filter(({ id }) => kept.has(id))
}

type Listener = () => void
const listeners = new Set<Listener>()

/** Says that something about the connections was signed or removed, so open cards read again. */
export function connectionsChanged(): void {
  for (const listener of [...listeners]) listener()
}

export function onConnectionsChanged(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
