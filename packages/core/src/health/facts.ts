import type { DatabaseSync } from "node:sqlite"
import { fact } from "@eido/schemas"
import type { CheckCode, Fact, GateConnectorHealth } from "@eido/schemas"
import { APPLE_CALENDAR_CONNECTOR } from "../connectors/apple-calendar/connector"
import { DRIVE_CONNECTOR } from "../connectors/drive/sync"
import { FILES_CONNECTOR } from "../connectors/files/scheduled"
import { GMAIL_CONNECTOR } from "../connectors/gmail/routes"
import { MESSAGES_CONNECTOR } from "../connectors/messages/sync"
import { CONNECTOR as PROTON_CONNECTOR } from "../connectors/proton/index"
import { CONNECTOR_NAME as PROTON_MAIL } from "../connectors/proton/manifest"
import { PROTON_DRIVE } from "../connectors/proton-drive/sync"
import { SIMPLEFIN_CONNECTOR } from "../connectors/simplefin/config"
import type { SyncRecord } from "../connectors/sync-status"
import { THINGS_CONNECTOR } from "../connectors/things/sync"

// What core knows about itself, as codes from eido's own declarations (ADR 0025). Counts at most:
// never an address, a file, an account or a word of what was read.

/** This many failed runs in a row are a problem; one or two are a bad moment. */
export const FAILED_RUNS = 3
const HOUR_MS = 60 * 60_000

const SYNC_CHECKS = {
  [GMAIL_CONNECTOR]: "gmail.sync",
  [DRIVE_CONNECTOR]: "google-drive.sync",
  [PROTON_MAIL]: "proton-mail.sync",
  [PROTON_DRIVE]: "proton-drive.sync",
  [APPLE_CALENDAR_CONNECTOR]: "apple.sync",
  [THINGS_CONNECTOR]: "things.sync",
  [MESSAGES_CONNECTOR]: "messages.sync",
  [FILES_CONNECTOR]: "files.sync",
  [SIMPLEFIN_CONNECTOR]: "simplefin.sync",
} as const

/** Every sync core can run, by the name its status is kept under. */
export type SyncName = keyof typeof SYNC_CHECKS

/** The name each sync keeps its place under in the index, where it is another one. */
const PLACES: Readonly<Partial<Record<SyncName, string>>> = {
  [PROTON_MAIL]: PROTON_CONNECTOR,
}

const isSync = (name: string): name is SyncName =>
  Object.hasOwn(SYNC_CHECKS, name)

/**
 * How one sync stands, or undefined when it has nothing to read: it is off, or the gate holds it
 * back and says why itself. `quietMs` is how long the Mac has been awake since the last good run.
 */
export function syncCode(
  record: SyncRecord,
  quietMs: number,
  readBefore: boolean
): CheckCode<(typeof SYNC_CHECKS)[SyncName]> | undefined {
  if (record.idle) return undefined
  if (record.reason === "entity_required") return "no-owner"
  // Twice its own pace and an hour more: a run that hangs reports no failure at all.
  if (record.failures >= FAILED_RUNS || quietMs > 2 * record.everyMs + HOUR_MS)
    return "failing"
  return record.synced || readBefore ? "synced" : "not-yet"
}

/** A model takes a minute or two to load, so not reaching it for less is no news. */
export const MODEL_START_MS = 5 * 60_000

/** How the local model stands, or undefined before anything asked for it. */
export function modelCode(model: {
  configured: boolean
  connected: boolean
  /** How long every try to reach it has failed. */
  failingForMs: number | undefined
}): CheckCode<"model.use"> | undefined {
  if (!model.configured) return "not-set"
  if (model.connected) return "ok"
  return model.failingForMs !== undefined && model.failingForMs > MODEL_START_MS
    ? "failing"
    : undefined
}

export type CoreHealthInput = {
  db: DatabaseSync
  syncs: () => readonly SyncRecord[]
  /** Whether the last write to the index failed. */
  indexFailing: () => boolean
  /** Files core knows of and has not read yet. */
  waitingFiles: () => number
  /** Whether the local model can be used; undefined before anything asked for it. */
  model: () => CheckCode<"model.use"> | undefined
  defaultEntity: () => Promise<string | null>
  /** The name on the owner's profile; eido makes the first entity by itself, so that says nothing. */
  ownerName: () => Promise<string>
  /** The settings that make core read calendars and folders. */
  reads: { calendars: boolean; folders: boolean }
  pickedFolders: () => Promise<number>
  connections: () => Promise<GateConnectorHealth["connectors"]>
  /** How the last read of the inbox went; undefined while there is none to read. */
  inbox?: () => CheckCode<"inbox.read"> | undefined
  /** Bank accounts, when SimpleFIN is on. */
  accounts?: () => { stored: number; waiting: number; bankProblem: boolean }
  now?: () => number
}

/** Collects core's facts. Call it at a steady pace: it counts the time the Mac is awake by it. */
export function createCoreHealth(
  input: CoreHealthInput
): () => Promise<Fact[]> {
  const now = input.now ?? Date.now
  const quiet = new Map<string, { since: number; ms: number }>()
  let last: number | undefined
  /** A gap much longer than the usual one was the Mac asleep, when no sync could run. */
  const awakeFor = (at: number): number => {
    const gap = last === undefined ? 0 : at - last
    last = at
    return Math.min(Math.max(gap, 0), 2 * 60_000)
  }
  const readBefore = input.db.prepare(
    "SELECT 1 FROM cursors WHERE connector = ? LIMIT 1"
  )

  const syncFacts = (at: number): Fact[] => {
    const awake = awakeFor(at)
    return input.syncs().flatMap((record) => {
      const { name, since } = record
      if (!isSync(name)) return []
      const before = quiet.get(name)
      const ms = before?.since === since ? before.ms + awake : 0
      quiet.set(name, { since, ms })
      const code = syncCode(
        record,
        ms,
        readBefore.get(PLACES[name] ?? name) !== undefined
      )
      return code === undefined ? [] : [fact(SYNC_CHECKS[name], code)]
    })
  }

  const readingFacts = async (): Promise<Fact[]> => {
    const { calendars, folders } = input.reads
    // A gate that does not answer says nothing about a setting nobody made.
    const connected =
      !calendars &&
      (await input.connections().catch(() => [])).some(
        ({ name, health }) =>
          name === APPLE_CALENDAR_CONNECTOR && health === "healthy"
      )
    const picked = folders ? 0 : await input.pickedFolders().catch(() => 0)
    return [
      fact(
        "apple.calendars",
        calendars ? "chosen" : connected ? "none-chosen" : "off"
      ),
      fact("files.reading", folders ? "on" : picked > 0 ? "not-read" : "off"),
    ]
  }

  return async () => {
    const facts = syncFacts(now())
    const waiting = input.waitingFiles()
    const model = input.model()
    const accounts = input.accounts?.()
    const inbox = input.inbox?.()
    return [
      ...facts,
      ...(await readingFacts()),
      fact(
        "profile.person",
        (await input.defaultEntity()) === null
          ? "missing"
          : (await input.ownerName()).trim() === ""
            ? "unnamed"
            : "set"
      ),
      input.indexFailing()
        ? fact("search.index", "failing")
        : waiting > 0
          ? fact("search.index", "behind", String(waiting))
          : fact("search.index", "ok"),
      ...(model === undefined ? [] : [fact("model.use", model)]),
      ...(inbox === undefined ? [] : [fact("inbox.read", inbox)]),
      ...(accounts === undefined || accounts.stored === 0
        ? []
        : [
            accounts.waiting > 0
              ? fact("simplefin.accounts", "waiting", String(accounts.waiting))
              : fact(
                  "simplefin.accounts",
                  accounts.bankProblem ? "bank-problem" : "assigned"
                ),
          ]),
    ]
  }
}
