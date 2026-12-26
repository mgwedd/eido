import type { DatabaseSync } from "node:sqlite"
import { writeQueueFor } from "../../db/write-queue"
import { purgeSourceRef } from "../../index/purge"
import { CODE_RULE, holdsOneTimeCode } from "./one-time-code"
import { MESSAGES_CONNECTOR } from "./sync"

// Removes the one-time codes that were indexed before core looked for them, or under an older rule.
// A message that comes in now is looked at before it is stored, so one pass over the rest is enough.

export const CODE_SCAN_STREAM = "messages-code-scan"
const BATCH = 500

type Progress = { rule: string; after: string | null }

/** How far the pass has come: `after` is the last id looked at, null once all were. */
function progress(db: DatabaseSync): Progress {
  const start: Progress = { rule: CODE_RULE, after: "" }
  const stored = db
    .prepare("SELECT cursor FROM cursors WHERE connector = ? AND stream = ?")
    .get(MESSAGES_CONNECTOR, CODE_SCAN_STREAM)?.["cursor"]
  if (typeof stored !== "string") return start
  const [rule, after] = stored.split(":")
  return rule !== CODE_RULE || after === undefined
    ? start
    : { rule, after: after === "done" ? null : after }
}

/** Looks at one batch in one transaction; returns how many texts went, or null when none are left. */
function scanBatch(db: DatabaseSync): number | null {
  const { after } = progress(db)
  if (after === null) return null
  const rows = db
    .prepare(
      `SELECT f.sha256, f.guid, f.chat, f.from_me, t.body, t.occurred_at
       FROM message_facts f JOIN document_text t ON t.sha256 = f.sha256
       WHERE f.sha256 > ? ORDER BY f.sha256 LIMIT ?`
    )
    .all(after, BATCH)
  const last = rows.at(-1)?.["sha256"]
  const next = typeof last === "string" ? last : "done"
  let removed = 0
  db.exec("BEGIN")
  try {
    for (const row of rows) {
      if (!holdsOneTimeCode(String(row["body"]))) continue
      const guid = String(row["guid"])
      removed += purgeSourceRef(db, MESSAGES_CONNECTOR, guid)
      // The owner's own still answers its conversation, as a redacted one does.
      if (row["from_me"] === 1)
        db.prepare(
          "INSERT OR REPLACE INTO message_answers (guid, chat, sent_at) VALUES (?, ?, ?)"
        ).run(guid, String(row["chat"]), String(row["occurred_at"]))
    }
    db.prepare(
      `INSERT INTO cursors (connector, stream, cursor, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (connector, stream) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`
    ).run(
      MESSAGES_CONNECTOR,
      CODE_SCAN_STREAM,
      `${CODE_RULE}:${next}`,
      new Date().toISOString()
    )
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
  return removed
}

/** Goes over the stored texts from where the last pass stopped; returns how many were removed. */
export async function removeStoredCodes(db: DatabaseSync): Promise<number> {
  let removed = 0
  for (;;) {
    const batch = await writeQueueFor(db).run(() => scanBatch(db))
    if (batch === null) return removed
    removed += batch
    // Let the API answer between two batches.
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}
