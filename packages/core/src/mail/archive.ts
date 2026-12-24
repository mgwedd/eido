import type { DatabaseSync } from "node:sqlite"
import { GMAIL_SOURCE } from "../connectors/gmail/routes"
import { senderKey } from "./marks"

// Which mail one sender still has in the Gmail inbox (#1425). The list counts it and the archive
// proposal names it, from the same rows. Proton Mail has no archive writer, so it never counts.

/** The most messages one `email.archive` names. */
export const ARCHIVE_LIMIT = 50

// CROSS JOIN keeps this order, from the sender's mail; SQLite would start from the whole inbox.
const FROM_INBOX = `mail_addresses a
  CROSS JOIN documents d ON d.sha256 = a.sha256 AND d.source = '${GMAIL_SOURCE}'
  CROSS JOIN mail_message_mailboxes m ON m.sha256 = d.sha256
  CROSS JOIN mail_inbox_state s
    ON s.source = d.source AND s.mailbox_id = m.mailbox_id AND s.source_ref = d.source_ref
  WHERE a.role = 'from' AND a.position = 0`

/** How many messages each of these senders has in the inbox; a sender with none is left out. */
export function archivableCounts(
  db: DatabaseSync,
  addresses: readonly string[]
): Map<string, number> {
  return new Map(
    db
      .prepare(
        `SELECT lower(trim(a.address)) AS sender, count(*) AS messages
         FROM (SELECT DISTINCT value FROM json_each(?)) wanted CROSS JOIN ${FROM_INBOX}
           AND lower(trim(a.address)) = wanted.value
         GROUP BY lower(trim(a.address))`
      )
      .all(JSON.stringify(addresses.map(senderKey)))
      .map((row) => [String(row["sender"]), Number(row["messages"])])
  )
}

export interface ArchiveBatch {
  messages: { messageId: string; sha256: string }[]
  /** How many more of the sender's messages are in the inbox. */
  left: number
}

/** The sender's newest inbox messages, from one mailbox: an archive runs in one account. */
export function archiveBatch(db: DatabaseSync, address: string): ArchiveBatch {
  const rows = db
    .prepare(
      `SELECT d.source_ref, d.sha256, m.mailbox_id FROM ${FROM_INBOX} AND lower(trim(a.address)) = ?
       ORDER BY (SELECT occurred_at FROM document_text t WHERE t.sha256 = d.sha256) DESC, d.sha256`
    )
    .all(senderKey(address))
  const messages = rows
    .filter((row) => row["mailbox_id"] === rows[0]?.["mailbox_id"])
    .slice(0, ARCHIVE_LIMIT)
    .map((row) => ({
      messageId: String(row["source_ref"]),
      sha256: String(row["sha256"]),
    }))
  return { messages, left: rows.length - messages.length }
}
