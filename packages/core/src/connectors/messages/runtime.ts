import type { DatabaseSync } from "node:sqlite"
import { healthAwareSyncRunner } from "../health-aware-sync"
import type { ConnectorHealthReader } from "../health-aware-sync"
import type { IngestEntities } from "../ingest-entity"
import { writeQueueFor } from "../../db/write-queue"
import { storePeople, unnamedChats } from "../../texts/people"
import { removeStoredCodes } from "./code-scan"
import { readHistory } from "./history"
import { MESSAGES_CONNECTOR, sweepDeletedMessages, syncMessages } from "./sync"
import type { MessagesClient } from "./sync"

/** How often the runtime asks which indexed messages are gone: deletion is found by sweep only. */
export const MESSAGES_PRESENT_INTERVAL_MS = 15 * 60_000

/** How often names are read again when no new conversation asks for it. */
export const MESSAGES_PEOPLE_INTERVAL_MS = 15 * 60_000

/** The data plane's log: an event name and string fields, never a message's text. */
export type MessagesSyncLog = (
  event: string,
  fields?: Readonly<Record<string, string>>
) => void

export interface MessagesSyncRuntime {
  db: DatabaseSync
  gate: ConnectorHealthReader
  client: MessagesClient
  entities: Pick<IngestEntities, "getDefaultEntityId">
  /** Called after a run that stored or removed something, as the other syncs do. */
  onBatchCommitted?: () => void
  log: MessagesSyncLog
  presentIntervalMs?: number
  peopleIntervalMs?: number
  now?: () => number
}

/**
 * Reads who the open conversations are with: when one shows up that core does not know, and at most
 * every `interval` otherwise. A conversation the gate cannot name is asked about once, not on every
 * run. Returns how many changed.
 */
function peopleRefresher(
  { db, client }: Pick<MessagesSyncRuntime, "db" | "client">,
  interval: number,
  now: () => number
): () => Promise<number> {
  let last: number | undefined
  let asked = new Set<string>()
  return async () => {
    const unnamed = unnamedChats(db)
    const due = last === undefined || now() - last >= interval
    if (!due && unnamed.every((chat) => asked.has(chat))) return 0
    last = now()
    asked = new Set(unnamed)
    const { people } = await client.people()
    return writeQueueFor(db).run(() => storePeople(db, people))
  }
}

/**
 * One Messages run at a time, for the scheduler: a sync from the stored cursor, the names of the
 * people, a bounded part of the history of newly opened conversations, then, at most every
 * `presentIntervalMs`, a sweep that removes the text of deleted messages. The gate's connector health
 * decides whether a run may read; a skipped run sends nothing. Names and history that cannot be read
 * leave the rest of the run as it is. A failure logs a fixed reason, never the error text, and the
 * next tick tries again.
 */
export function createMessagesSyncRuntime(
  input: MessagesSyncRuntime
): () => Promise<void> {
  const { db, gate, client, entities, onBatchCommitted, log } = input
  const interval = input.presentIntervalMs ?? MESSAGES_PRESENT_INTERVAL_MS
  const now = input.now ?? Date.now
  const refreshPeople = peopleRefresher(
    input,
    input.peopleIntervalMs ?? MESSAGES_PEOPLE_INTERVAL_MS,
    now
  )
  let codesLooked = false
  let lastSweep: number | undefined
  let running: Promise<void> | undefined

  /** What is stored already goes even while the gate cannot read Messages. */
  const removeCodes = async (): Promise<void> => {
    if (codesLooked) return
    try {
      const removed = await removeStoredCodes(db)
      codesLooked = true
      if (removed === 0) return
      log("messages_codes_removed", { removed: String(removed) })
      onBatchCommitted?.()
    } catch {
      log("messages_codes_failed", { reason: "scan_failed" })
    }
  }

  const read = async (): Promise<{
    ingested: number
    removed: number
    named: number
  }> => {
    const synced = await syncMessages({ db, client, entities })
    const named = await refreshPeople().catch(() => {
      log("messages_people_failed", { reason: "read_failed" })
      return 0
    })
    const history = await readHistory({ db, client, entities }).catch(() => {
      log("messages_history_failed", { reason: "read_failed" })
      return { ingested: 0, removed: 0 }
    })
    const ingested = synced.ingested + history.ingested
    const removed = synced.removed + history.removed
    if (lastSweep !== undefined && now() - lastSweep < interval)
      return { ingested, removed, named }
    const swept = await sweepDeletedMessages({ db, client })
    lastSweep = now()
    return { ingested, removed: removed + swept.removed, named }
  }

  const once = async (): Promise<void> => {
    await removeCodes()
    try {
      const run = await healthAwareSyncRunner(gate)(MESSAGES_CONNECTOR, read)
      if (run.status === "skipped") return
      const { ingested, removed, named } = run.result
      if (ingested + removed + named === 0) return
      log("messages_synced", {
        ingested: String(ingested),
        removed: String(removed),
        ...(named === 0 ? {} : { named: String(named) }),
      })
      onBatchCommitted?.()
    } catch {
      log("messages_sync_failed", { reason: "run_failed" })
    }
  }

  return () => {
    running ??= once().finally(() => {
      running = undefined
    })
    return running
  }
}
