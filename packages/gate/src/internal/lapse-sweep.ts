import type { DatabaseSync } from "node:sqlite"
import { letGoMoved } from "./conversation"
import type { ConversationCheck } from "./conversation"
import type { Log } from "./http"
import { expireAllLapsed } from "./intents"

// Lets go of proposals nobody looks at: opening a card or the list checks them too. Time costs
// nothing to check, so it is checked every minute. A conversation is a read of the mailbox or
// Messages, which a mail service may count, so each is read at the start and once an hour; opening
// its card and sending it read it too.

const EVERY_MS = 60_000
const CONVERSATIONS_EVERY = 60

export type LapseSweep = {
  /** One run, or the one in flight: two never overlap. */
  run: () => Promise<void>
  /** Ends the timer and waits for the run in flight, so the database can be closed after it. */
  stop: () => Promise<void>
}

/** Starts with a run at once. A run that fails is logged without content and the next one tries again. */
export function startLapseSweep({
  db,
  now,
  check,
  everyMs = EVERY_MS,
  log,
}: {
  db: DatabaseSync
  now: () => number
  /** Absent, only time lets a proposal go. */
  check?: ConversationCheck | undefined
  everyMs?: number
  log: Log
}): LapseSweep {
  let runs = 0
  let stopped = false
  let inFlight: Promise<void> | undefined

  async function conversations(ask: ConversationCheck): Promise<void> {
    const rows = db
      .prepare(
        "SELECT id FROM intents WHERE state = 'pending' ORDER BY created_at ASC, rowid ASC"
      )
      .all()
    for (const row of rows) {
      if (stopped) return
      await letGoMoved(db, String(row["id"]), ask)
    }
  }

  async function sweep(): Promise<void> {
    const reads = runs % CONVERSATIONS_EVERY === 0
    runs += 1
    try {
      expireAllLapsed(db, now())
      if (reads && check !== undefined) await conversations(check)
    } catch {
      log("lapse_sweep_failed")
    }
  }

  const run = (): Promise<void> => {
    if (stopped) return inFlight ?? Promise.resolve()
    inFlight ??= sweep().finally(() => {
      inFlight = undefined
    })
    return inFlight
  }

  const timer = setInterval(() => void run(), everyMs)
  timer.unref()
  void run()
  return {
    run,
    stop: async () => {
      stopped = true
      clearInterval(timer)
      await inFlight
    },
  }
}
