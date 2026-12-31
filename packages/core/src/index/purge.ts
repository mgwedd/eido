import type { DatabaseSync } from "node:sqlite"

/**
 * The sources whose indexed text can be removed. Only Messages (ADR 0017, decision 6): every other
 * source's text stays immutable, and the schema refuses the clear for any other source.
 */
export type PurgeableSource = "messages"

export interface PurgeOptions {
  /**
   * A version to keep: the current head after an edit. Every other version's text is removed and
   * the head is left as it is. Without it, every version is removed and the head is cleared.
   */
  keep?: string
}

/**
 * Remove Eido's copy of the text of one source item: the body, title and header columns of each
 * stored version, so the FTS trigger drops their search rows, plus their name keys and message
 * facts, and every prepared reply, summary, topic match and password find made from it. The documents rows stay, so a later sync that
 * delivers a removed version again finds it stored and leaves it removed. Core keeps no vectors.
 * `openIndex` has what goes overwritten, and the database has no write-ahead log that could hold it.
 * Returns how many versions lost text.
 * Runs in a savepoint, so it joins the caller's transaction when there is one.
 */
export function purgeSourceRef(
  db: DatabaseSync,
  source: PurgeableSource,
  sourceRef: string,
  options: PurgeOptions = {}
): number {
  const keep = options.keep ?? null
  db.exec("SAVEPOINT purge_source_ref")
  try {
    const versions = db
      .prepare(
        `SELECT d.sha256 FROM documents d WHERE d.source = ? AND d.source_ref = ?
         AND (? IS NULL OR d.sha256 <> ?)`
      )
      .all(source, sourceRef, keep, keep)
      .map((row) => String(row["sha256"]))
    const clear = db.prepare(
      `UPDATE document_text SET body = '', title = NULL, occurred_at = NULL, message_id = NULL,
         in_reply_to = NULL, references_json = NULL, thread_id = NULL, attachment_of = NULL
       WHERE sha256 = ? AND NOT (body = '' AND title IS NULL AND occurred_at IS NULL
         AND message_id IS NULL AND in_reply_to IS NULL AND references_json IS NULL
         AND thread_id IS NULL AND attachment_of IS NULL)`
    )
    const dropNames = db.prepare("DELETE FROM name_keys WHERE sha256 = ?")
    const dropFacts = db.prepare("DELETE FROM message_facts WHERE sha256 = ?")
    // The table is the ledger's; a file still at the index schema has none.
    const dropPreparations =
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reply_preparations'"
        )
        .get() === undefined
        ? undefined
        : db.prepare(
            "DELETE FROM reply_preparations WHERE EXISTS (SELECT 1 FROM json_each(sources_json) WHERE value = ?)"
          )
    const dropAccess = db.prepare(
      "DELETE FROM access_items WHERE item IN (SELECT item FROM access_sources WHERE sha256 = ?)"
    )
    const dropFind = db.prepare(
      "DELETE FROM password_finds WHERE document_id = ?"
    )
    let cleared = 0
    for (const sha256 of versions) {
      cleared += Number(clear.run(sha256).changes)
      dropNames.run(sha256)
      dropFacts.run(sha256)
      dropPreparations?.run(sha256)
      dropAccess.run(sha256)
      dropFind.run(sha256)
    }
    if (keep === null)
      db.prepare(
        `UPDATE document_heads SET sha256 = NULL, updated_at = ?
         WHERE source = ? AND source_ref = ? AND sha256 IS NOT NULL`
      ).run(new Date().toISOString(), source, sourceRef)
    db.exec("RELEASE purge_source_ref")
    return cleared
  } catch (error) {
    db.exec("ROLLBACK TO purge_source_ref")
    db.exec("RELEASE purge_source_ref")
    throw error
  }
}
