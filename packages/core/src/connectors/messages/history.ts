import type { DatabaseSync } from "node:sqlite"
import { writeQueueFor } from "../../db/write-queue"
import {
  MESSAGES_CONNECTOR,
  MESSAGES_PAGE_LIMIT,
  ingestPage,
  storedCursor,
} from "./sync"
import type { MessagesSyncOptions } from "./sync"

// Reads newly opened conversations from their start. The sync has one cursor, and it is long past
// what was written in a conversation the owner opens today, so those are read with a cursor of their
// own. They are read together: the ones that wait become one batch, and one opened meanwhile is in
// the next. The batch and its cursor are stored, so a restart goes on where it was.

export const HISTORY_STREAM = "messages-history"
/** The most pages one run reads: the sync runs every minute, and new messages come first. */
export const HISTORY_PAGES_PER_RUN = 10

/** Whether a conversation is not read from its start yet. */
export const hasHistory = (db: DatabaseSync): boolean =>
  db.prepare("SELECT 1 FROM message_chats WHERE history <> 'done'").get() !==
  undefined

/** The conversations of the batch in progress; starts the next one when there is none. */
function batchOf(db: DatabaseSync): string[] {
  const reading = (): string[] =>
    db
      .prepare(
        "SELECT chat FROM message_chats WHERE history = 'reading' ORDER BY chat"
      )
      .all()
      .map((row) => String(row["chat"]))
  const going = reading()
  if (going.length > 0) return going
  db.exec("BEGIN")
  try {
    db.exec(
      "UPDATE message_chats SET history = 'reading' WHERE history = 'waiting'"
    )
    // What is left of a batch whose conversations were all closed.
    dropCursor(db)
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
  return reading()
}

const dropCursor = (db: DatabaseSync): void => {
  db.prepare("DELETE FROM cursors WHERE connector = ? AND stream = ?").run(
    MESSAGES_CONNECTOR,
    HISTORY_STREAM
  )
}

/** A conversation that is closed at any page of its batch is read from its start when it opens again. */
const leaveBatch = (db: DatabaseSync, open: readonly string[]): void => {
  db.prepare(
    `UPDATE message_chats SET history = 'waiting'
     WHERE history = 'reading' AND chat NOT IN (SELECT value FROM json_each(?))`
  ).run(JSON.stringify(open))
}

/** Reads at most `HISTORY_PAGES_PER_RUN` pages; returns how many message versions were stored. */
export async function readHistory({
  db,
  client,
  entities,
  onPage,
}: MessagesSyncOptions): Promise<{
  pages: number
  ingested: number
  removed: number
}> {
  const result = { pages: 0, ingested: 0, removed: 0 }
  const queue = writeQueueFor(db)
  const entityId = await entities.getDefaultEntityId()
  while (result.pages < HISTORY_PAGES_PER_RUN) {
    const only = await queue.run(() => batchOf(db))
    if (only.length === 0) return result
    const page = await client.sync({
      cursor: storedCursor(db, HISTORY_STREAM),
      limit: MESSAGES_PAGE_LIMIT,
      only,
    })
    // One that was closed meanwhile is left alone here; the sync removes what is stored of it.
    const open = new Set(page.conversations)
    const stored = await queue.run(() =>
      ingestPage(db, page, entityId, {
        stream: HISTORY_STREAM,
        chats: new Set(only.filter((chat) => open.has(chat))),
        settle: () => {
          leaveBatch(db, page.conversations)
          if (page.more) return 0
          db.exec(
            "UPDATE message_chats SET history = 'done' WHERE history = 'reading'"
          )
          dropCursor(db)
          return 0
        },
      })
    )
    onPage?.(stored)
    result.pages++
    result.ingested += stored.ingested
    result.removed += stored.removed
  }
  return result
}
