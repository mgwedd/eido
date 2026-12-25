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

/**
 * Reads what the index stores the inbox messages with a Message-ID header under: that id as the same
 * parser reads it, and more when several mails have it. One in the sent folder is none of them,
 * unless it is the only one.
 */
function refReader(db: DatabaseSync): (messageId: string) => Promise<string[]> {
  const stored = db.prepare(
    `SELECT DISTINCT d.source_ref FROM document_text t JOIN documents d ON d.sha256 = t.sha256
     WHERE t.message_id = ? AND d.source = 'proton'
       AND NOT EXISTS (SELECT 1 FROM mail_sent s WHERE s.sha256 = d.sha256)`
  )
  return async (messageId) => {
    const parsed = await parseMessage(
      encoder.encode(`Message-ID: ${messageId}\r\n\r\n`)
    )
    const id = parsed.messageId ?? messageId
    const refs = stored.all(id).map((row) => String(row["source_ref"]))
    return refs.length === 0 ? [id] : refs
  }
}

/** The inbox state of the last `INBOX_STATE_DAYS` days, or of fewer when the gate cuts the list. */
export async function readProtonInboxState(
  db: DatabaseSync,
  source: Pick<ProtonMailSource, "listFlags">,
  now: Date
): Promise<InboxState> {
  const refsOf = refReader(db)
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
