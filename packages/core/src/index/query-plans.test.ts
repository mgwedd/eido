import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { MIGRATIONS, openIndex } from "./schema"

// The lookups mail sync and extraction run once per message, as they are written there. Each must
// start from its index: without it every message reads every document or mailbox row (#1422).
const LOOKUPS = [
  {
    name: "a Proton message already indexed",
    step: "SEARCH t USING INDEX document_text_message_id (message_id=?)",
    sql: `SELECT 1 FROM document_text t JOIN documents d ON d.sha256 = t.sha256
          JOIN mail_message_mailboxes m ON m.sha256 = d.sha256
          WHERE t.message_id = ? AND d.source = ? AND m.mailbox_id = ? LIMIT 1`,
  },
  {
    name: "a PDF attachment left to reparse",
    step: "SEARCH t USING INDEX document_text_attachment_of (attachment_of=?)",
    sql: `SELECT 1 FROM documents d JOIN document_text t ON t.sha256 = d.sha256
          WHERE d.source = ? AND t.attachment_of = ? AND d.mime = 'application/pdf'
            AND t.body = '' LIMIT 1`,
  },
  {
    name: "the mail of a thread",
    step: "SEARCH t USING INDEX document_text_thread_id (thread_id=?)",
    sql: `SELECT d.sha256 FROM documents d JOIN document_text t ON t.sha256 = d.sha256
          WHERE d.source = ? AND d.entity_id IS ? AND t.thread_id = ?`,
  },
  {
    name: "a Gmail message already indexed",
    step: "SEARCH d USING INDEX documents_source_ref (source_ref=?)",
    sql: `SELECT 1 FROM documents d JOIN mail_message_mailboxes m ON m.sha256 = d.sha256
          WHERE d.source = ? AND d.source_ref = ? AND m.mailbox_id = ? LIMIT 1`,
  },
  {
    name: "the message an attachment came with",
    step: "SEARCH documents USING INDEX documents_source_ref (source_ref=?)",
    sql: "SELECT sha256 FROM documents WHERE source = ? AND source_ref = ?",
  },
]

const plan = (db: DatabaseSync, sql: string): string =>
  db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all()
    .map((row) => String(row["detail"]))
    .join("\n")

let dir: string
let path: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-plans-"))
  path = join(dir, "eido-data.db")
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("per-message lookups", () => {
  it.each(LOOKUPS)("finds $name by its index", ({ sql, step }) => {
    const db = openIndex(path)

    expect(plan(db, sql)).toContain(step)

    db.close()
  })

  it("indexes a database made before the indexes, keeping its rows", () => {
    const old = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 24)) old.exec(migration)
    old.exec("PRAGMA user_version = 24")
    old.exec(
      `INSERT INTO documents (sha256, source, source_ref, mime, ingested_at)
       VALUES ('aa', 'proton', '<a@example.invalid>', 'message/rfc822', '2026-01-01T00:00:00Z');
       INSERT INTO document_text (sha256, body, message_id, thread_id)
       VALUES ('aa', 'hello', '<a@example.invalid>', '<root@example.invalid>')`
    )
    old.close()

    const db = openIndex(path)

    expect(
      db
        .prepare("SELECT sha256, body FROM document_text WHERE message_id = ?")
        .all("<a@example.invalid>")
    ).toEqual([{ sha256: "aa", body: "hello" }])
    for (const { sql, step } of LOOKUPS) expect(plan(db, sql)).toContain(step)
    db.close()
  })
})
