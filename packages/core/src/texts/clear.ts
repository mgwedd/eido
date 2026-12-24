import type { DatabaseSync } from "node:sqlite"
import { writeQueueFor } from "../db/write-queue"

// Conversations the owner sorted in eido. macOS has no way to archive, label or mark a text as read
// for another app, so the mark is eido's own and nothing in Messages changes. It says through which
// message the owner is done, and a later message from someone else needs attention by itself.

/** The most conversations one call clears or restores. */
export const MAX_CLEAR = 200

export interface ClearMark {
  /** When the last message it covers was sent. */
  at: number
  guid: string
  clearedAt: number
}

/** What says whether a mark covers a text. */
export interface Received {
  guid: string
  at: number
  ingestedAt: number
}

/** Whether the owner was done with this text: it is no later than the last one the mark covers. */
export const covers = (mark: ClearMark, text: Received): boolean =>
  text.at < mark.at ||
  (text.at === mark.at &&
    (text.guid === mark.guid || text.ingestedAt <= mark.clearedAt))

/** Every mark, by conversation. */
export const clearMarks = (db: DatabaseSync): Map<string, ClearMark> =>
  new Map(
    db
      .prepare(
        "SELECT chat, through_guid, through_at, cleared_at FROM message_clears"
      )
      .all()
      .map((row) => [
        String(row["chat"]),
        {
          at: Date.parse(String(row["through_at"])),
          guid: String(row["through_guid"]),
          clearedAt: Date.parse(String(row["cleared_at"])),
        },
      ])
  )

/** Says whether a conversation is cleared, from the id of the newest text someone else wrote in it. */
export function clearedReader(
  db: DatabaseSync
): (chat: string, received: string | null) => boolean {
  const marks = clearMarks(db)
  const read = db.prepare(
    `SELECT d.source_ref, d.ingested_at, t.occurred_at FROM documents d
     JOIN document_text t ON t.sha256 = d.sha256 WHERE d.sha256 = ?`
  )
  return (chat, received) => {
    const mark = marks.get(chat)
    if (mark === undefined) return false
    const row = received === null ? undefined : read.get(received)
    return (
      row === undefined ||
      covers(mark, {
        guid: String(row["source_ref"]),
        at: Date.parse(String(row["occurred_at"])),
        ingestedAt: Date.parse(String(row["ingested_at"])),
      })
    )
  }
}

/** The open owed replies on texts, by conversation. */
function openReplies(db: DatabaseSync): Map<string, Dismissed[]> {
  const replies = new Map<string, Dismissed[]>()
  const rows = db
    .prepare(
      `SELECT o.id, o.updated_at, f.chat FROM obligations o
       JOIN message_facts f ON f.sha256 = o.doc_id
       WHERE o.status = 'open' AND o.direction = 'owed'`
    )
    .all()
  for (const row of rows) {
    const chat = String(row["chat"])
    const known = replies.get(chat) ?? []
    replies.set(chat, known)
    known.push({ id: Number(row["id"]), updatedAt: String(row["updated_at"]) })
  }
  return replies
}

interface Dismissed {
  id: number
  updatedAt: string
}

function parseDismissed(json: string): Dismissed[] {
  const parsed: unknown = JSON.parse(json)
  if (!Array.isArray(parsed)) return []
  return parsed.flatMap((row: unknown) =>
    typeof row === "object" &&
    row !== null &&
    "id" in row &&
    typeof row.id === "number" &&
    "updatedAt" in row &&
    typeof row.updatedAt === "string"
      ? [{ id: row.id, updatedAt: row.updatedAt }]
      : []
  )
}

/** Runs `work` in one transaction on the connection's write queue. */
const write = <T>(db: DatabaseSync, work: () => T): Promise<T> =>
  writeQueueFor(db).run(() => {
    db.exec("BEGIN IMMEDIATE")
    try {
      const result = work()
      db.exec("COMMIT")
      return result
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  })

/**
 * Marks conversations as done through their newest message, and dismisses their open owed replies.
 * Returns the ones that were marked: one that is not open, or that holds no text, is left out.
 */
export function clearConversations(
  db: DatabaseSync,
  chats: readonly string[],
  now: Date
): Promise<string[]> {
  return write(db, () => {
    const newest = db.prepare(
      `SELECT f.guid, t.occurred_at FROM message_facts f
       JOIN message_chats c ON c.chat = f.chat
       JOIN document_text t ON t.sha256 = f.sha256
       WHERE f.chat = ? ORDER BY t.occurred_at DESC, f.sha256 DESC LIMIT 1`
    )
    const before = db.prepare(
      "SELECT dismissed_json FROM message_clears WHERE chat = ?"
    )
    const open = openReplies(db)
    const dismiss = db.prepare(
      "UPDATE obligations SET status = 'dismissed' WHERE id = ?"
    )
    const mark = db.prepare(
      `INSERT OR REPLACE INTO message_clears
         (chat, through_guid, through_at, cleared_at, dismissed_json) VALUES (?, ?, ?, ?, ?)`
    )
    return [...new Set(chats)].filter((chat) => {
      const last = newest.get(chat)
      if (last === undefined) return false
      const rows = open.get(chat) ?? []
      for (const { id } of rows) dismiss.run(id)
      // Clearing twice keeps what the first time dismissed, so one undo brings it back.
      const earlier = before.get(chat)?.["dismissed_json"]
      mark.run(
        chat,
        String(last["guid"]),
        String(last["occurred_at"]),
        now.toISOString(),
        JSON.stringify([
          ...(typeof earlier === "string" ? parseDismissed(earlier) : []),
          ...rows,
        ])
      )
      return true
    })
  })
}

/**
 * Takes the marks off and opens the newest owed reply each one dismissed, as it was. The reply pass
 * must run after this: it closes again what was answered meanwhile or is too old. Returns the
 * conversations that had a mark.
 */
export function restoreConversations(
  db: DatabaseSync,
  chats: readonly string[]
): Promise<string[]> {
  return write(db, () => {
    const stored = db.prepare(
      "SELECT dismissed_json FROM message_clears WHERE chat = ?"
    )
    const drop = db.prepare("DELETE FROM message_clears WHERE chat = ?")
    const open = openReplies(db)
    // The change time goes back too: only a row that the owner did not touch is settled by code.
    const reopen = db.prepare(
      "UPDATE obligations SET status = 'open', updated_at = ? WHERE id = ? AND status = 'dismissed'"
    )
    return [...new Set(chats)].filter((chat) => {
      const json = stored.get(chat)?.["dismissed_json"]
      if (typeof json !== "string") return false
      drop.run(chat)
      const last = parseDismissed(json).at(-1)
      if (last !== undefined && !open.has(chat))
        reopen.run(last.updatedAt, last.id)
      return true
    })
  })
}
