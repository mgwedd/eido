import type { DatabaseSync } from "node:sqlite"
import { INBOX_STATE_DAYS, dayBefore } from "../mail/inbox-state"
import type { InboxState } from "../mail/inbox-state"
import { parseMessage } from "../mail/parse"
import type { ProtonMailSource } from "./source"

const INBOX = "INBOX"

/**
 * Days to ask for, in turn, until the gate returns a whole list. A cut list does not say which day
 * it reaches back to, so a shorter window is read instead of guessing.
 */
const WINDOWS = [INBOX_STATE_DAYS, 14, 7, 3, 1] as const

const encoder = new TextEncoder()

/** The id the index stores for a Message-ID header: the same parser reads both. */
export async function sourceRef(messageId: string): Promise<string> {
  const parsed = await parseMessage(
    encoder.encode(`Message-ID: ${messageId}\r\n\r\n`)
  )
  return parsed.messageId ?? messageId
}

/**
 * Reads what a mailbox's messages that the gate gives an id, its Message-ID header or the fallback,
 * are stored under: that id as the same parser reads it, or as `sharedRef` has it. One in the sent
 * folder is none of them, unless there is no other.
 */
function refReader(
  db: DatabaseSync,
  mailboxId: string
): (messageId: string) => Promise<string[]> {
  // The range is for the index: ";" comes right after the ":" of a shared reference.
  const stored = db.prepare(
    `SELECT d.source_ref, EXISTS (SELECT 1 FROM mail_sent s WHERE s.sha256 = d.sha256) AS sent
     FROM documents d
     WHERE d.source_ref >= ?1 AND d.source_ref < ?1 || ';'
       AND d.source_ref IN (?1, ?1 || ':' || d.sha256) AND +d.source = 'proton'
       AND EXISTS (SELECT 1 FROM mail_message_mailboxes m
         WHERE m.sha256 = d.sha256 AND m.mailbox_id = ?2)`
  )
  const mailbox = mailboxId.trim().toLowerCase()
  return async (messageId) => {
    const id = await sourceRef(messageId)
    const mails = stored.all(id, mailbox)
    const received = mails.filter((row) => row["sent"] === 0)
    const refs = (received.length > 0 ? received : mails).map((row) =>
      String(row["source_ref"])
    )
    return refs.length === 0 ? [id] : refs
  }
}

/** The inbox state of the last `INBOX_STATE_DAYS` days, or of fewer when the gate cuts the list. */
export async function readProtonInboxState(
  db: DatabaseSync,
  source: Pick<ProtonMailSource, "listFlags">,
  mailboxId: string,
  now: Date
): Promise<InboxState> {
  const refsOf = refReader(db, mailboxId)
  for (const days of WINDOWS) {
    // A day more than is claimed: IMAP compares the server's local day, not the UTC one.
    const list = await source.listFlags(INBOX, dayBefore(now, days + 1))
    if (list.truncated) continue
    const unread = new Map<string, boolean>()
    for (const message of list.messages) {
      // Two copies of one message share an id: unread if either is.
      for (const ref of await refsOf(message.messageId))
        unread.set(ref, unread.get(ref) === true || !message.seen)
    }
    return { since: dayBefore(now, days), unread }
  }
  throw new Error("the inbox list is cut even for one day")
}
