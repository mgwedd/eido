import type { DatabaseSync } from "node:sqlite"
import { writeQueueFor } from "../db/write-queue"

// The senders the owner marked as not important (#1425): mail addresses and text handles, in lower
// case. The two reply passes (obligations/) read the marks, so what a mark dismissed stays away.

export const senderKey = (address: string): string =>
  address.trim().toLowerCase()

export function markedSenders(db: DatabaseSync): Set<string> {
  return new Set(
    db
      .prepare("SELECT address FROM mail_sender_marks")
      .all()
      .map((row) => String(row["address"]))
  )
}

/**
 * Stores or clears a mark. Marking dismisses the sender's open owed replies, also one the owner
 * reopened; clearing brings none of them back. Returns how many were dismissed.
 */
export function setSenderMark(
  db: DatabaseSync,
  address: string,
  notImportant: boolean,
  now: Date
): Promise<number> {
  const key = senderKey(address)
  return writeQueueFor(db).run(() => {
    if (!notImportant) {
      db.prepare("DELETE FROM mail_sender_marks WHERE address = ?").run(key)
      return 0
    }
    db.exec("BEGIN IMMEDIATE")
    try {
      db.prepare(
        "INSERT OR IGNORE INTO mail_sender_marks (address, marked_at) VALUES (?, ?)"
      ).run(key, now.toISOString())
      const dismiss = db.prepare(
        "UPDATE obligations SET status = 'dismissed' WHERE id = ?"
      )
      const open = db
        .prepare(
          "SELECT id, party FROM obligations WHERE status = 'open' AND direction = 'owed' AND party IS NOT NULL"
        )
        .all()
        .filter((row) => senderKey(String(row["party"])) === key)
      for (const row of open) dismiss.run(Number(row["id"]))
      db.exec("COMMIT")
      return open.length
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  })
}
