import type { DatabaseSync } from "node:sqlite"
import { writeQueueFor } from "../../db/write-queue"

// Which indexed mail is still in the inbox, and which of it is unread (#1424), kept in
// `mail_inbox_state` and `mail_inbox_reads`. A document never changes, so this state is apart from
// it and is read again after every mail sync.

/** Days of mail one read covers. */
export const INBOX_STATE_DAYS = 31

export type InboxState = {
  /** First UTC day (`YYYY-MM-DD`) the state covers in full: older mail has an unknown state. */
  since: string
  /** Every inbox message read, by `documents.source_ref`, and whether it is unread. */
  unread: ReadonlyMap<string, boolean>
}

/** The UTC day `days` before `now`, as `YYYY-MM-DD`. */
export function dayBefore(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10)
}

/** Replaces the account's state in one transaction. */
function store(
  db: DatabaseSync,
  source: string,
  mailbox: string,
  state: InboxState,
  readAt: Date
): void {
  db.exec("BEGIN IMMEDIATE")
  try {
    db.prepare(
      "DELETE FROM mail_inbox_state WHERE source = ? AND mailbox_id = ?"
    ).run(source, mailbox)
    const insert = db.prepare(
      "INSERT INTO mail_inbox_state (source, mailbox_id, source_ref, unread) VALUES (?, ?, ?, ?)"
    )
    for (const [ref, unread] of state.unread)
      insert.run(source, mailbox, ref, unread ? 1 : 0)
    db.prepare(
      `INSERT INTO mail_inbox_reads (source, mailbox_id, since, read_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (source, mailbox_id) DO UPDATE SET since = excluded.since, read_at = excluded.read_at`
    ).run(source, mailbox, state.since, readAt.toISOString())
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

/**
 * Reads the account's inbox state and stores it. It never throws: a read that fails or is
 * incomplete leaves the previous state, whose `read_at` says how old it is, and the mail sync it
 * follows has already succeeded.
 */
export async function refreshInboxState(
  db: DatabaseSync,
  source: string,
  accountRef: string,
  read: (now: Date) => Promise<InboxState>,
  now: Date = new Date()
): Promise<void> {
  try {
    const state = await read(now)
    // The form `mail_message_mailboxes.mailbox_id` has, so the two join.
    const mailbox = accountRef.trim().toLowerCase()
    await writeQueueFor(db).run(() => store(db, source, mailbox, state, now))
  } catch {
    // The next sync reads it again.
  }
}
