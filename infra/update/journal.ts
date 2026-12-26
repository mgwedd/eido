// The journal of the update that runs (`app/update.json`). Every phase is written here before it
// starts, so whatever happens to the Mac, the next start knows how far the update came and what
// is true of the databases. It is written whole or not at all (effects.ts).
import { isAbsolute, normalize } from "node:path"

import {
  validateStackUpdate,
  validateWhatsNew,
  type StackUpdate,
  type WhatsNew,
} from "@eido/schemas"

import { isCommit } from "./layout.ts"

export type UpdateRun = NonNullable<StackUpdate["run"]>
export type UpdateLast = NonNullable<StackUpdate["last"]>
export type Phase = UpdateRun["phase"]
export type Why = NonNullable<UpdateLast["why"]>

/** What a database held at one moment: enough to tell a migration, and anything decided since. */
export type DatabaseState = {
  /** Where it is. The version that finishes an update may not be the one that wrote this down. */
  path: string
  /** False when there was no file; going back then removes the one the trial made. */
  there: boolean
  /** The schema version, `<index>.<ledger>` for core's. */
  schema: string
  /** The newest entry of the gate's audit log. */
  head?: string
  /** What the owner took out of sight, as only core writes it down (`databaseState`). */
  hidden?: string
  /** What else the owner did that only core wrote down (`databaseState`). */
  did?: string
}
/** Every database of the update, by name. The gate's is always one: its audit log decides. */
export type DatabaseStates = { gate: DatabaseState } & Record<
  string,
  DatabaseState
>

/** The way back, decided once and then followed to its end however often it is interrupted. */
export type WayBack = {
  why: Why
  /** Put the databases back from the copy. */
  restore: boolean
  /** The copy does not hold something the owner did in core since, which has to be said. */
  lost?: true
  /** They are back. Nothing restores them again: the version before may have written since. */
  restored?: true
  /** `current` names the version before again, so it may be started. */
  ready?: true
  /** The version before could not be made ready; tried again from this time on (epoch ms). */
  retryAt?: number
  tries?: number
}

export type Journal = {
  format: 1
  /** 32 hex characters: names the copy of the databases and the entry in the history. */
  id: string
  /** app: a signed offer, checked against GitHub again. terminal: a commit of a checkout. */
  kind: "app" | "terminal"
  /** The version that ran. Missing only when nothing on this Mac says which one it was. */
  from?: string
  commit: string
  /** The checkout both commits can be fetched from, for the terminal and for the first update. */
  checkout?: string
  /** Milliseconds since 1970. */
  startedAt: number
  phase: Phase
  news: WhatsNew[]
  /** The databases as they were copied, before the new version touched them. */
  copied?: DatabaseStates
  /** The same after the trial: what the live gate wrote comes after this end of its audit log. */
  tried?: DatabaseStates
  /** The trial passed and the new version may go live. */
  committed?: true
  back?: WayBack
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const PHASES: readonly Phase[] = [
  "getting",
  "building",
  "stopping",
  "copying",
  "trying",
  "starting",
  "going-back",
]
const WHYS: readonly Why[] = [
  "download_failed",
  "build_failed",
  "mac_restarted",
  "did_not_start",
  "database_failed",
  "did_not_answer",
  "disk_full",
  "stopped",
  "unknown",
]
const oneOf = <T extends string>(
  values: readonly T[],
  value: unknown
): T | undefined => values.find((known) => known === value)

function parseState(value: unknown): DatabaseState | undefined {
  if (!isRecord(value)) return undefined
  const { path, there, schema, head, hidden, did } = value
  // Going back writes to this path, or removes what is there.
  if (typeof path !== "string" || !isAbsolute(path) || normalize(path) !== path)
    return undefined
  if (typeof there !== "boolean" || typeof schema !== "string") return undefined
  if (head !== undefined && typeof head !== "string") return undefined
  if (hidden !== undefined && typeof hidden !== "string") return undefined
  if (did !== undefined && typeof did !== "string") return undefined
  return {
    path,
    there,
    schema,
    ...(head === undefined ? {} : { head }),
    ...(hidden === undefined ? {} : { hidden }),
    ...(did === undefined ? {} : { did }),
  }
}

export const DATABASE_NAME = /^[a-z][a-z0-9-]{0,40}$/

function parseStates(value: unknown): DatabaseStates | undefined {
  if (!isRecord(value)) return undefined
  const states: Record<string, DatabaseState> = {}
  for (const [name, entry] of Object.entries(value)) {
    const state = parseState(entry)
    // The name is a file name in the directory of the copies.
    if (state === undefined || !DATABASE_NAME.test(name)) return undefined
    states[name] = state
  }
  const { gate } = states
  return gate === undefined ? undefined : { gate, ...states }
}

function parseBack(value: unknown): WayBack | undefined {
  if (!isRecord(value)) return undefined
  const why = oneOf(WHYS, value["why"])
  const { restore, lost, restored, ready, retryAt, tries } = value
  if (why === undefined || typeof restore !== "boolean") return undefined
  return {
    why,
    restore,
    ...(lost === true ? { lost } : {}),
    ...(restored === true ? { restored } : {}),
    ...(ready === true ? { ready } : {}),
    ...(typeof retryAt === "number" ? { retryAt } : {}),
    ...(typeof tries === "number" ? { tries } : {}),
  }
}

/** News read back from a file this code wrote; anything else is dropped, never shown. */
export const parseNews = (value: unknown): WhatsNew[] =>
  Array.isArray(value)
    ? value.flatMap((entry) => {
        const checked = validateWhatsNew(entry)
        return checked.ok ? [checked.value] : []
      })
    : []

/**
 * The journal in `text`. A journal that cannot be read throws: it was never half written, so
 * something else changed it, and guessing would decide over the databases.
 */
export function parseJournal(text: string): Journal {
  const unreadable = () =>
    new Error(
      "app/update.json cannot be read, so it is not known how far an update came. The databases from before it are in app/backup. If no update was running, delete app/update.json"
    )
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw unreadable()
  }
  if (!isRecord(value) || value["format"] !== 1) throw unreadable()
  const { id, commit, from, checkout, startedAt } = value
  const kind = oneOf(["app", "terminal"] as const, value["kind"])
  const phase = oneOf(PHASES, value["phase"])
  const known = <T>(raw: unknown, parse: (value: unknown) => T | undefined) => {
    if (raw === undefined) return undefined
    const parsed = parse(raw)
    if (parsed === undefined) throw unreadable()
    return parsed
  }
  const copied = known(value["copied"], parseStates)
  const tried = known(value["tried"], parseStates)
  const back = known(value["back"], parseBack)
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{32}$/.test(id) ||
    typeof commit !== "string" ||
    !isCommit(commit) ||
    (from !== undefined && (typeof from !== "string" || !isCommit(from))) ||
    (checkout !== undefined && typeof checkout !== "string") ||
    typeof startedAt !== "number" ||
    !Number.isFinite(startedAt) ||
    kind === undefined ||
    phase === undefined ||
    // Each phase stands on what the one before it wrote down.
    (phase === "going-back" && back === undefined) ||
    (back?.restore === true && copied === undefined) ||
    ((phase === "trying" || phase === "starting") && copied === undefined) ||
    (phase === "starting" && tried === undefined)
  )
    throw unreadable()
  return {
    format: 1,
    id,
    kind,
    ...(from === undefined ? {} : { from }),
    commit,
    ...(checkout === undefined ? {} : { checkout }),
    startedAt,
    phase,
    news: parseNews(value["news"]),
    ...(copied === undefined ? {} : { copied }),
    ...(tried === undefined ? {} : { tried }),
    ...(value["committed"] === true ? { committed: true } : {}),
    ...(back === undefined ? {} : { back }),
  }
}

/** The journal as it is written. One that could not be read back throws here, while it can be helped. */
export function formatJournal(journal: Journal): string {
  const text = `${JSON.stringify(journal)}\n`
  parseJournal(text)
  return text
}

/** The part of the journal people see. */
export const runView = (journal: Journal): UpdateRun => ({
  commit: journal.commit,
  phase: journal.phase,
  startedAt: new Date(journal.startedAt).toISOString(),
})

/**
 * What a start of eido has to do about an update.
 * go: start what `current` names. wait: an update is at a point where nothing may start.
 * recover: an update was cut off, and its runner is gone; finish it first.
 */
export type Turn = "go" | "wait" | "recover"

export function turnOf(input: {
  journal: Journal | undefined
  /** The id of the update the history already ended, so its journal is only left over. */
  ended: string | undefined
  current: string | undefined
  /** Whether a runner is alive. */
  running: boolean
  now: number
}): Turn {
  const { journal, current } = input
  if (journal === undefined || journal.id === input.ended) return "go"
  if (!input.running) {
    // Whoever wrote the journal starts the runner next; nothing has changed yet.
    const age = input.now - journal.startedAt
    if (journal.phase === "getting" && age >= 0 && age < START_MS) return "go"
    const retryAt = journal.back?.retryAt
    // A clock set back would otherwise put the next try off for as long.
    return retryAt !== undefined &&
      retryAt > input.now &&
      retryAt - input.now <= MAX_RETRY_MS
      ? "wait"
      : "recover"
  }
  switch (journal.phase) {
    case "getting":
    case "building":
      return "go"
    case "starting":
      return journal.committed === true && current === journal.commit
        ? "go"
        : "wait"
    case "going-back":
      return journal.back?.ready === true && current === journal.from
        ? "go"
        : "wait"
    default:
      return "wait"
  }
}

/** The time a runner has to take over a journal just written. */
export const START_MS = 30_000

/** The wait after the first, second and every later try to make the version before ready. */
export const RETRY_MS = [1, 5, 30].map((minutes) => minutes * 60_000)
export const MAX_RETRY_MS = 30 * 60_000
export const retryAfter = (tries: number): number =>
  RETRY_MS[Math.min(Math.max(tries, 1), RETRY_MS.length) - 1] ?? MAX_RETRY_MS

/** Read back from the history by the schema the supervisor answers with. */
export function parseLast(value: unknown): UpdateLast | undefined {
  const checked = validateStackUpdate({
    daily: false,
    looking: false,
    last: value,
  })
  return checked.ok ? checked.value.last : undefined
}
