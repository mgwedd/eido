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

/** The inbox state of the last `INBOX_STATE_DAYS` days, or of fewer when the gate cuts the list. */
export async function readProtonInboxState(
  source: Pick<ProtonMailSource, "listFlags">,
  now: Date
): Promise<InboxState> {
  for (const days of WINDOWS) {
    // A day more than is claimed: IMAP compares the server's local day, not the UTC one.
    const list = await source.listFlags(INBOX, dayBefore(now, days + 1))
    if (list.truncated) continue
    const unread = new Map<string, boolean>()
    for (const message of list.messages) {
      const ref = await sourceRef(message.messageId)
      // Two copies of one message share an id: unread if either is.
      unread.set(ref, unread.get(ref) === true || !message.seen)
    }
    return { since: dayBefore(now, days), unread }
  }
  throw new Error("the inbox list is cut even for one day")
}
