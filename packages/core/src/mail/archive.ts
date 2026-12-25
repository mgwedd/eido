import type { DatabaseSync } from "node:sqlite"
import { GMAIL_SOURCE } from "../connectors/gmail/routes"
import { sha256Hex } from "../digest/fingerprint"
import { senderKey } from "./marks"

// Which mail one sender still has in the Gmail inbox (#1425). The list says how much and
// which, and the archive proposal names it, from the same rows. Proton Mail has no archive writer, so it never counts.

/** The most messages one `email.archive` names. */
export const ARCHIVE_LIMIT = 50

// CROSS JOIN keeps this order, from the sender's mail; SQLite would start from the whole inbox.
const FROM_INBOX = `mail_addresses a
  CROSS JOIN documents d ON d.sha256 = a.sha256 AND d.source = '${GMAIL_SOURCE}'
  CROSS JOIN mail_message_mailboxes m ON m.sha256 = d.sha256
  CROSS JOIN mail_inbox_state s
    ON s.source = d.source AND s.mailbox_id = m.mailbox_id AND s.source_ref = d.source_ref
  WHERE a.role = 'from' AND a.position = 0`

export interface ArchiveBatch {
  messages: { messageId: string; sha256: string }[]
  /** How many more of the sender's messages are in the inbox. */
  left: number
}

/**
 * The newest inbox messages of each of these senders, from one mailbox each: an archive runs in one
 * account. A sender with none is left out.
 */
export function archiveBatches(
  db: DatabaseSync,
  addresses: readonly string[]
): Map<string, ArchiveBatch> {
  const rows = db
    .prepare(
      `SELECT wanted.value AS sender, d.source_ref, d.sha256, m.mailbox_id
       FROM (SELECT DISTINCT value FROM json_each(?)) wanted CROSS JOIN ${FROM_INBOX}
         AND lower(trim(a.address)) = wanted.value
       ORDER BY (SELECT occurred_at FROM document_text t WHERE t.sha256 = d.sha256) DESC, d.sha256`
    )
    .iterate(JSON.stringify(addresses.map(senderKey)))
  const found = new Map<string, ArchiveBatch & { mailbox: unknown }>()
  for (const row of rows) {
    const sender = String(row["sender"])
    let batch = found.get(sender)
    if (batch === undefined) {
      batch = { messages: [], left: 0, mailbox: row["mailbox_id"] }
      found.set(sender, batch)
    }
    if (
      row["mailbox_id"] === batch.mailbox &&
      batch.messages.length < ARCHIVE_LIMIT
    )
      batch.messages.push({
        messageId: String(row["source_ref"]),
        sha256: String(row["sha256"]),
      })
    else batch.left += 1
  }
  return new Map(
    [...found].map(([sender, { messages, left }]) => [
      sender,
      { messages, left },
    ])
  )
}

/** What one archive of this sender takes now. */
export const archiveBatch = (db: DatabaseSync, address: string): ArchiveBatch =>
  archiveBatches(db, [address]).get(senderKey(address)) ?? {
    messages: [],
    left: 0,
  }

/** Names the messages of one archive, whatever their order: the web app compares it with the gate's. */
export const archiveIdsHash = ({ messages }: ArchiveBatch): string =>
  sha256Hex(JSON.stringify(messages.map(({ messageId }) => messageId).sort()))
