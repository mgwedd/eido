import type { DatabaseSync } from "node:sqlite"
import { UNREAD_MIME } from "../connectors/mail/parse"
import { PROTON_SKIPPED_MIME } from "../connectors/proton/sync"
import { isExtractableMime } from "../extraction/ingest"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import type { BriefCoverage } from "./types"

const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`

/**
 * "Looked through N new messages and M documents since yesterday" when that is all the window held,
 * "Looked through N of T new messages and M of D documents" when some could not be. A brief with no
 * lines opens with `empty` and drops "since yesterday". The words are true of all of them: a
 * document in which the word search finds nothing that asks for anything is not read by the model.
 */
export function coverageLine(
  coverage: BriefCoverage,
  hasLines: boolean,
  empty = "Nothing new or due."
): string {
  const complete =
    coverage.messagesRead === coverage.messagesTotal &&
    coverage.documentsRead === coverage.documentsTotal
  const messages = complete
    ? plural(coverage.messagesRead, "new message", "new messages")
    : `${coverage.messagesRead} of ${plural(coverage.messagesTotal, "new message", "new messages")}`
  const documents = complete
    ? plural(coverage.documentsRead, "document", "documents")
    : `${coverage.documentsRead} of ${plural(coverage.documentsTotal, "document", "documents")}`
  const looked = `Looked through ${messages} and ${documents}`
  return hasLines
    ? `${looked}${complete ? " since yesterday" : ""}`
    : `${empty} ${looked}.`
}

/** What a message is stored as: its text, or its headers alone. */
const MESSAGE_MIMES: ReadonlySet<string> = new Set([
  "message/rfc822",
  PROTON_SKIPPED_MIME,
  UNREAD_MIME,
])

/**
 * Counts the messages and documents that came in in (windowStart, windowEnd] and that extraction
 * handles, so not to-dos, events or texts. One is read once it has an extraction row, including
 * `processed_empty`; one whose extraction failed has none, and neither has a message that is
 * known by its headers alone. Of a file that changed, only the version it has now counts. The counts come from
 * queries only.
 */
export function windowCoverage(
  db: DatabaseSync,
  windowStart: string,
  windowEnd: string
): Omit<BriefCoverage, "skipped"> {
  const rows = db
    .prepare(
      `SELECT d.mime,
              COUNT(*) AS total,
              SUM(EXISTS (SELECT 1 FROM extractions e WHERE e.doc_id = d.sha256)) AS read
       FROM documents d
       WHERE d.ingested_at > ? AND d.ingested_at <= ? AND ${LIVE_DOCUMENT_PREDICATE}
       GROUP BY d.mime`
    )
    .all(windowStart, windowEnd)
  const messages = { read: 0, total: 0 }
  const documents = { read: 0, total: 0 }
  for (const row of rows) {
    const mime = String(row["mime"])
    const isMessage = MESSAGE_MIMES.has(mime)
    if (!isMessage && !isExtractableMime(mime)) continue
    const counts = isMessage ? messages : documents
    counts.read += Number(row["read"])
    counts.total += Number(row["total"])
  }
  return {
    messagesRead: messages.read,
    messagesTotal: messages.total,
    documentsRead: documents.read,
    documentsTotal: documents.total,
    windowStart,
    windowEnd,
  }
}
