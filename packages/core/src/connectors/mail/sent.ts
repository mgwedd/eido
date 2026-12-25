import type { DatabaseSync } from "node:sqlite"
import { asciiAddress } from "./auth-results"

// What the sent streams (Gmail `SENT`, Proton `Sent`) tell the rest of core. Two facts are kept as
// rows of the sync cursor table, beside the streams they come from: whether a connector's first
// pass over sent mail has finished, and which addresses the owner sends from. `mail_sent` names
// the mails themselves, so that a mail with a forged From never counts as one the owner sent.

export const GMAIL_SENT_LABEL = "SENT"
export const PROTON_SENT_FOLDER = "Sent"

/** The connectors (and document sources) whose mail has a sent stream. */
export const MAIL_SOURCES = ["gmail", "proton"] as const
const MAIL_SOURCE_LIST = MAIL_SOURCES.map((source) => `'${source}'`).join(", ")

const COMPLETE_STREAM = "sent-complete"
/** The same for a pass that also filled `mail_sent`, which older passes did not. */
const NAMED_STREAM = "sent-named"
const SENDER_PREFIX = "sent-from:"

const put = (db: DatabaseSync, connector: string, stream: string): void => {
  db.prepare(
    `INSERT OR IGNORE INTO cursors (connector, stream, cursor, updated_at)
     VALUES (?, ?, '1', ?)`
  ).run(connector, stream, new Date().toISOString())
}

/** Records that `connector` has read its sent mail through once. It stays recorded. */
export function markSentComplete(db: DatabaseSync, connector: string): void {
  put(db, connector, COMPLETE_STREAM)
  put(db, connector, NAMED_STREAM)
}

const unfinished = (db: DatabaseSync, stream: string): boolean =>
  db
    .prepare(
      `SELECT 1 FROM cursors WHERE connector IN (${MAIL_SOURCE_LIST})
       AND connector NOT IN (SELECT connector FROM cursors WHERE stream = ?) LIMIT 1`
    )
    .get(stream) !== undefined

/**
 * Whether a mail connector that has synced anything has not finished its first pass over sent
 * mail. Mail in one account is often answered from another, so any one of them is enough.
 */
export const sentPassPending = (db: DatabaseSync): boolean =>
  unfinished(db, COMPLETE_STREAM)

/** Whether `mail_sent` may still lack mail the owner sent, so not finding one there says nothing. */
export const sentMailUnknown = (db: DatabaseSync): boolean =>
  unfinished(db, NAMED_STREAM)

/**
 * Records messages read from a sent stream, by the digest of what was read. A digest with no
 * document is left out: the same mail was stored from another read. Run it inside the transaction that
 * stores the messages.
 */
export function recordSentMail(
  db: DatabaseSync,
  digests: Iterable<string>
): void {
  const add = db.prepare(
    "INSERT OR IGNORE INTO mail_sent (sha256) SELECT sha256 FROM documents WHERE sha256 = ?"
  )
  for (const digest of digests) add.run(digest)
}

/**
 * Records the From addresses of messages read from a sent stream, so mail the owner sends from an
 * alias is known to be theirs. Run it inside the transaction that stores those messages.
 */
export function recordSentSenders(
  db: DatabaseSync,
  connector: string,
  documents: readonly {
    addresses?: readonly { role: string; address: string }[]
  }[]
): void {
  for (const document of documents)
    for (const { role, address } of document.addresses ?? [])
      if (role === "from")
        put(db, connector, `${SENDER_PREFIX}${address.trim().toLowerCase()}`)
}

/**
 * The configured account addresses and every address sent mail was seen from, lowercased. One whose
 * domain is in another script is there in both of its forms.
 */
export function ownerAddresses(
  db: DatabaseSync,
  configured: readonly string[]
): Set<string> {
  const own = new Set(configured.map((address) => address.trim().toLowerCase()))
  const rows = db
    .prepare(
      `SELECT stream FROM cursors WHERE connector IN (${MAIL_SOURCE_LIST}) AND stream LIKE ?`
    )
    .all(`${SENDER_PREFIX}%`)
  for (const row of rows)
    own.add(String(row["stream"]).slice(SENDER_PREFIX.length))
  return new Set([...own].flatMap((one) => [one, asciiAddress(one) ?? one]))
}

/**
 * Whether a stored document is mail the owner sent to someone else, or an attachment of one. A
 * note the owner sends only to themself is not: it is something they asked to see again.
 */
export function isOutgoingMail(
  db: DatabaseSync,
  sha256: string,
  configured: readonly string[]
): boolean {
  const row = db
    .prepare(
      `SELECT d.source, t.attachment_of FROM documents d
       JOIN document_text t ON t.sha256 = d.sha256 WHERE d.sha256 = ?`
    )
    .get(sha256)
  const source = row?.["source"]
  if (!MAIL_SOURCES.some((mail) => mail === source)) return false
  const parent = row?.["attachment_of"]
  const message =
    typeof parent === "string"
      ? db
          .prepare(
            "SELECT sha256 FROM documents WHERE source = ? AND source_ref = ?"
          )
          .get(String(source), parent)?.["sha256"]
      : sha256
  if (typeof message !== "string") return false
  const addresses = db
    .prepare("SELECT role, address FROM mail_addresses WHERE sha256 = ?")
    .all(message)
  const own = ownerAddresses(db, configured)
  const isOwn = (address: unknown): boolean =>
    own.has(String(address).trim().toLowerCase())
  return (
    addresses.some((a) => a["role"] === "from" && isOwn(a["address"])) &&
    addresses.some(
      (a) =>
        (a["role"] === "to" || a["role"] === "cc" || a["role"] === "bcc") &&
        !isOwn(a["address"])
    )
  )
}
