import type { DatabaseSync } from "node:sqlite"
import { forgetGoneDays } from "../../access/feed"
import { healthAwareSyncRunner } from "../health-aware-sync"
import type { ConnectorHealthReader } from "../health-aware-sync"
import type { IngestEntities } from "../ingest-entity"
import { recordedSync, syncBehind, syncOff } from "../sync-runs"
import type { SyncStatusRecorder } from "../sync-status"
import { writeQueueFor } from "../../db/write-queue"
import { storePeople, unnamedChats } from "../../texts/people"
import { removeStoredCodes } from "./code-scan"
import { hasHistory, readHistory } from "./history"
import { MESSAGES_CONNECTOR, sweepDeletedMessages, syncMessages } from "./sync"
import type { MessagesClient, PageCounts } from "./sync"

/** How often the runtime asks which indexed messages are gone: deletion is found by sweep only. */
export const MESSAGES_PRESENT_INTERVAL_MS = 15 * 60_000

/** How often names are read again when no new conversation asks for it. */
export const MESSAGES_PEOPLE_INTERVAL_MS = 15 * 60_000

/** How long a day whose texts are all gone is still told of as gone. */
export const GONE_DAYS = 90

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
  /** Called after a run that stored or removed something, also when it failed after that. */
  onBatchCommitted?: () => void
  syncStatus?: SyncStatusRecorder
  /** Hears which of the owner's choices the texts are of (`choice.ts`). */
  onChoice?: (choice: string | undefined) => void
  log: MessagesSyncLog
  presentIntervalMs?: number
  peopleIntervalMs?: number
  now?: () => number
}

/** What a run committed so far. */
interface Done extends PageCounts {
  /** Conversations whose people or names changed. */
  named: number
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
    const people = await client.people()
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
  const { db, gate, entities, onBatchCommitted, syncStatus, log } = input
  /** The choice of the last page, and the one the last whole sync ended under. */
  let page: string | undefined
  let whole: string | undefined
  const readUnder = (choice: string | undefined): void => {
    if (choice === whole) return
    whole = choice
    input.onChoice?.(choice)
  }
  const client: MessagesClient = {
    ...input.client,
    async sync(request) {
      const answer = await input.client.sync(request)
      page = answer.choice
      // Texts of what another choice opens may be stored now, until a sync under it is whole.
      if (page !== whole) readUnder(undefined)
      return answer
    },
  }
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
      // It removes them in parts, and the ones before the failure are gone.
      onBatchCommitted?.()
    }
  }

  /** Adds to `done` what each step committed, which stands when a later one fails. */
  const read = async (done: Done): Promise<void> => {
    const onPage = ({ ingested, removed }: PageCounts): void => {
      done.ingested += ingested
      done.removed += removed
    }
    await recordedSync(
      db,
      MESSAGES_CONNECTOR,
      async () => {
        await syncMessages({ db, client, entities, onPage })
        readUnder(page)
        done.named = await refreshPeople().catch(() => {
          log("messages_people_failed", { reason: "read_failed" })
          return 0
        })
        if (!hasHistory(db)) return
        await syncBehind(db, MESSAGES_CONNECTOR)
        await readHistory({ db, client, entities, onPage }).catch(() => {
          log("messages_history_failed", { reason: "read_failed" })
        })
      },
      () => !hasHistory(db)
    )
    if (lastSweep !== undefined && now() - lastSweep < interval) return
    done.removed += (await sweepDeletedMessages({ db, client })).removed
    const day = new Date(now() - GONE_DAYS * 86_400_000)
    await writeQueueFor(db).run(() =>
      forgetGoneDays(db, day.toISOString().slice(0, 10))
    )
    lastSweep = now()
  }

  const once = async (): Promise<void> => {
    await removeCodes()
    const done: Done = { ingested: 0, removed: 0, named: 0 }
    try {
      const run = await healthAwareSyncRunner(gate)(
        MESSAGES_CONNECTOR,
        () => read(done),
        () => syncOff(db, MESSAGES_CONNECTOR)
      )
      if (run.status === "skipped") syncStatus?.idle(MESSAGES_CONNECTOR)
      else syncStatus?.synced(MESSAGES_CONNECTOR)
    } catch (error) {
      syncStatus?.failed(MESSAGES_CONNECTOR, error)
      log("messages_sync_failed", { reason: "run_failed" })
    }
    const { ingested, removed, named } = done
    if (ingested + removed + named === 0) return
    log("messages_synced", {
      ingested: String(ingested),
      removed: String(removed),
      ...(named === 0 ? {} : { named: String(named) }),
    })
    onBatchCommitted?.()
  }

  return () => {
    running ??= once().finally(() => {
      running = undefined
    })
    return running
  }
}
