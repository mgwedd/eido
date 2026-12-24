/**
 * Prepared replies (#1417): one row per connector thread with an open owed reply. The upper half is
 * the last good preparation, kept while a newer one is made; the failure columns belong to the
 * thread content, prompt version and model in `failed_key`. `sources_json` lists every document
 * the preparation was written from, so a purge of one removes the row, and every memory that shaped
 * it as `memory:<id>:<hash of its words>`, so a change to one does too.
 */
export const REPLY_PREPARATIONS_SQL = `
CREATE TABLE reply_preparations (
  thread_ref TEXT PRIMARY KEY,
  fingerprint TEXT,
  prepared_key TEXT,
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  sources_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(sources_json)),
  failed_key TEXT,
  failed_fingerprint TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT,
  retry_at TEXT
);
`
