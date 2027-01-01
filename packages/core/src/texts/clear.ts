import type { DatabaseSync } from "node:sqlite"
import type { CoreApiTextsSeen } from "@eido/schemas"
import { writeQueueFor } from "../db/write-queue"

// Conversations the owner sorted in eido. macOS has no way to archive, label or mark a text as read
// for another app, so the mark is eido's own and nothing in Messages changes. It says how far the
// owner had seen the conversation, and any other message from someone else needs attention by itself.

export interface ClearMark {
  /** When the newest text the owner saw was sent. */
  at: number
  /** The last message on the Mac that was read by then. */
  rowid: number
}

/** What says whether a mark covers a text. */
export interface Received {
  at: number
  macRowid: number | null
}

/**
 * Whether the owner was done with this text. A text can reach the Mac after ones that were sent
 * later, so its time alone does not say so: it must also have been on the Mac. A text from the
 * history of a conversation was, however late it is read, and so was one that is edited now.
 */
export const covers = (mark: ClearMark, text: Received): boolean =>
  text.at <= mark.at && (text.macRowid === null || text.macRowid <= mark.rowid)

export const rowidOf = (value: unknown): number | null =>
  typeof value === "number" ? value : null

/** Every mark, by conversation. */
export const clearMarks = (db: DatabaseSync): Map<string, ClearMark> =>
  new Map(
    db
      .prepare("SELECT chat, through_at, through_rowid FROM message_clears")
      .all()
      .map((row) => [
        String(row["chat"]),
        {
          at: Date.parse(String(row["through_at"])),
          rowid: Number(row["through_rowid"]),
        },
      ])
  )

/** Says whether a conversation is cleared: its mark covers every text someone else wrote in it. */
export function clearedReader(db: DatabaseSync): (chat: string) => boolean {
  const marks = clearMarks(db)
  // Whole seconds, so that both ways of writing a time compare the same; `covers` decides.
  const later = db.prepare(
    `SELECT f.mac_rowid, t.occurred_at FROM message_facts f
     JOIN document_text t ON t.sha256 = f.sha256
     WHERE f.chat = ? AND f.from_me = 0 AND (f.mac_rowid > ? OR t.occurred_at >= ?)`
  )
  const known = new Map<string, boolean>()
  return (chat) => {
    const answered = known.get(chat)
    if (answered !== undefined) return answered
    const mark = marks.get(chat)
    const cleared =
      mark !== undefined &&
      later
        .all(chat, mark.rowid, new Date(mark.at).toISOString().slice(0, 19))
        .every((row) =>
          covers(mark, {
            at: Date.parse(String(row["occurred_at"])),
            macRowid: rowidOf(row["mac_rowid"]),
          })
        )
    known.set(chat, cleared)
    return cleared
  }
}

/** An open owed reply, and the text it is owed to. */
type OpenReply = Dismissed & Received

/** The open owed replies on texts, by conversation. */
function openReplies(db: DatabaseSync): Map<string, OpenReply[]> {
  const replies = new Map<string, OpenReply[]>()
  const rows = db
    .prepare(
      `SELECT o.id, o.updated_at, f.chat, f.mac_rowid, t.occurred_at FROM obligations o
       JOIN message_facts f ON f.sha256 = o.doc_id
       JOIN document_text t ON t.sha256 = o.doc_id
       WHERE o.status = 'open' AND o.direction = 'owed'`
    )
    .all()
  for (const row of rows) {
    const chat = String(row["chat"])
    const known = replies.get(chat) ?? []
    replies.set(chat, known)
    known.push({
      id: Number(row["id"]),
      updatedAt: String(row["updated_at"]),
      at: Date.parse(String(row["occurred_at"])),
      macRowid: rowidOf(row["mac_rowid"]),
    })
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

/** The owed replies that the marks there are now dismissed. */
export const dismissedByClear = (db: DatabaseSync): Set<number> =>
  new Set(
    db
      .prepare("SELECT dismissed_json FROM message_clears")
      .all()
      .flatMap((row) =>
        parseDismissed(String(row["dismissed_json"])).map(({ id }) => id)
      )
  )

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
 * Marks conversations as done as far as the owner saw them, and dismisses the open owed replies to
 * what they saw. A text that came in since stays as it is. Returns the conversations that were
 * marked: one that is not open, or that holds no text, is left out.
 */
export function clearConversations(
  db: DatabaseSync,
  chats: readonly { chat: string; seen: CoreApiTextsSeen }[]
): Promise<string[]> {
  return write(db, () => {
    const holdsText = db.prepare(
      `SELECT 1 FROM message_chats c WHERE c.chat = ?
       AND EXISTS (SELECT 1 FROM message_facts f WHERE f.chat = c.chat)`
    )
    const before = db.prepare(
      "SELECT dismissed_json FROM message_clears WHERE chat = ?"
    )
    const marks = clearMarks(db)
    const open = openReplies(db)
    const dismiss = db.prepare(
      "UPDATE obligations SET status = 'dismissed' WHERE id = ?"
    )
    const store = db.prepare(
      `INSERT OR REPLACE INTO message_clears
         (chat, through_at, through_rowid, dismissed_json) VALUES (?, ?, ?, ?)`
    )
    const asked = new Map(chats.map(({ chat, seen }) => [chat, seen]))
    return [...asked].flatMap(([chat, seen]) => {
      if (holdsText.get(chat) === undefined) return []
      // An older list on another screen takes nothing back of what is cleared.
      const known = marks.get(chat)
      const mark: ClearMark = {
        at: Math.max(Date.parse(seen.at), known?.at ?? 0),
        rowid: Math.max(seen.rowid, known?.rowid ?? 0),
      }
      const rows = (open.get(chat) ?? []).filter((row) => covers(mark, row))
      for (const { id } of rows) dismiss.run(id)
      // Clearing twice keeps what the first time dismissed, so one undo brings it back.
      const earlier = before.get(chat)?.["dismissed_json"]
      store.run(
        chat,
        new Date(mark.at).toISOString(),
        mark.rowid,
        JSON.stringify([
          ...(typeof earlier === "string" ? parseDismissed(earlier) : []),
          ...rows.map(({ id, updatedAt }) => ({ id, updatedAt })),
        ])
      )
      return [chat]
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
