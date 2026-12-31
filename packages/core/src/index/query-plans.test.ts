import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { syncTexts, text } from "../connectors/messages/messages.test-support"
import { ledgerFixture, sha } from "../ledger/ledger.test-support"
import { archiveBatch } from "../mail/archive"
import { parseMailFilter } from "../mail/filter"
import { mailList } from "../mail/list"
import {
  harness,
  madeUpInbox,
  NOW as CATCH_UP_NOW,
} from "../catch-up/catch-up.test-support"
import { insertObligation } from "../ledger/store"
import { due, letters, NOW, owed, OWNER } from "../mail/mail.test-support"
import { mailThread } from "../mail/view"
import { MIGRATIONS, openIndex } from "./schema"

// The lookups mail sync and extraction run once per message, as they are written there. Each must
// start from its index: without it every message reads every document or mailbox row (#1422).
const LOOKUPS = [
  {
    name: "a Proton message already indexed",
    step: "SEARCH t USING INDEX document_text_message_id (message_id=?)",
    sql: `SELECT d.sha256, f.content_hash,
            (SELECT a.address FROM mail_checks c JOIN mail_addresses a ON a.sha256 = c.sha256
              WHERE c.sha256 = d.sha256 AND c.vouched = 1 AND a.role = 'from' LIMIT 1) AS author
          FROM document_text t JOIN documents d ON d.sha256 = t.sha256
          JOIN mail_message_mailboxes m ON m.sha256 = d.sha256 AND m.mailbox_id = ?
          LEFT JOIN mail_message_facts f ON f.sha256 = d.sha256
          WHERE t.message_id = ? AND d.source = ?`,
  },
  {
    name: "a reference another Proton document has",
    step: "SEARCH documents USING INDEX documents_source_ref (source_ref>? AND source_ref<?)",
    sql: `SELECT 1 FROM documents WHERE source_ref >= ?1 AND source_ref < ?1 || '$'
          AND substr(source_ref, length(?1) + 2) NOT GLOB '*[^0-9]*' AND source = ?2 LIMIT 1`,
  },
  {
    name: "what a Proton message in the inbox is stored under",
    step: "SEARCH d USING INDEX documents_source_ref (source_ref>? AND source_ref<?)",
    sql: `SELECT d.source_ref FROM documents d
          WHERE d.source_ref >= ?1 AND d.source_ref < ?1 || ';'
            AND d.source_ref IN (?1, ?1 || ':' || d.sha256) AND +d.source = 'proton'
            AND EXISTS (SELECT 1 FROM mail_message_mailboxes m
              WHERE m.sha256 = d.sha256 AND m.mailbox_id = ?2)`,
  },
  {
    name: "a PDF attachment left to reparse",
    step: "SEARCH t USING INDEX document_text_attachment_of (attachment_of=?)",
    sql: `SELECT 1 FROM documents d JOIN document_text t ON t.sha256 = d.sha256
          WHERE d.source = ? AND t.attachment_of = ? AND d.mime = 'application/pdf'
            AND t.body = '' LIMIT 1`,
  },
  {
    name: "the files attached to a mail",
    step: "SEARCH t USING INDEX document_text_attachment_of (attachment_of=?)",
    sql: `SELECT t.title, t.body FROM document_text t CROSS JOIN documents d ON d.sha256 = t.sha256
          WHERE t.attachment_of = ? AND d.source = ?`,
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

/** A mail or document table read whole, a table SQLite indexes as it goes, or the entity index. */
const SLOW =
  /^SCAN (documents|document_text|mail_addresses|[da]) <-|^SCAN t (?!USING INDEX document_text_by_date)|AUTOMATIC|documents_entity/

/** The plan steps of every statement `run` prepares, each with its statement. */
async function steps(
  db: DatabaseSync,
  run: () => void | Promise<void>
): Promise<string[]> {
  const prepare = vi.spyOn(db, "prepare")
  await run()
  const statements = new Set(prepare.mock.calls.map(([sql]) => sql))
  prepare.mockRestore()
  return [...statements].flatMap((sql) =>
    plan(db, sql)
      .split("\n")
      .map((step) => `${step} <- ${sql}`)
  )
}

// The Mail page reads on core's only thread, over the whole mailbox (#1425). Every statement it runs
// has to start from an index that narrows it: a step below that reads a whole table, or the entity
// index, which holds nearly every document, made one list take seconds on 30,000 messages.
describe("the Mail page", () => {
  const FILTERS = [
    "",
    "q=plan",
    "person=ada",
    "from=2029-01-01&to=2030-02-01",
    "account=me@example.invalid",
    "unread=1",
    "texts=1",
    "attachment=1",
    "q=plan&person=ada&from=2029-01-01&account=me@example.invalid&unread=1&attachment=1",
  ]

  it("reads no large table whole, whatever the filter", async () => {
    // The ledger's database: it has the entity index, which the index alone does not.
    const { db, property } = await ledgerFixture()
    letters(db, property.id, [
      {
        id: "a",
        from: "ada@example.invalid",
        subject: "Plan",
        file: "x.txt",
        inbox: "unread",
      },
      { id: "b", from: "news@example.invalid", bulk: true, inbox: "read" },
    ])
    await syncTexts(db, property.id, [
      text("t", "2030-02-20T10:00:00Z", "Plan?"),
    ])
    await owed(db, property.id, "a")
    await due(db, property.id, "b", "2030-03-02")
    const taken = await steps(db, () => {
      for (const query of FILTERS) {
        const parsed = parseMailFilter(
          new URLSearchParams(query),
          NOW,
          "Etc/UTC"
        )
        if (parsed.ok) mailList(db, parsed.filter, OWNER, NOW, "Etc/UTC")
      }
      mailThread(db, sha("a"), OWNER.addresses)
      archiveBatch(db, "news@example.invalid")
    })

    expect(taken.filter((step) => SLOW.test(step))).toEqual([])
    // The list walks the messages by date and stops at its last row.
    expect(
      taken.some((step) =>
        step.startsWith("SCAN t USING INDEX document_text_by_date <- ")
      )
    ).toBe(true)
    db.close()
  })
})

// The catch-up sorts the whole inbox on the same thread, so its joins start from the inbox too.
describe("the catch-up", () => {
  it("looks every message up by an index", async () => {
    const { db, property } = await ledgerFixture()
    const world = harness(db, property.id, madeUpInbox(40).letters)
    await world.read()
    await insertObligation(db, {
      entityId: property.id,
      action: "Pay",
      status: "open",
      docId: String(
        db.prepare("SELECT sha256 FROM documents").get()?.["sha256"]
      ),
      span: { start: 0, end: 5 },
      dueAt: CATCH_UP_NOW.toISOString().slice(0, 10),
    })
    const taken = await steps(db, async () => {
      const { groups } = await world.catchUp.view()
      expect(groups.length).toBeGreaterThan(1)
    })

    expect(taken.some((step) => step.includes("documents_source_ref"))).toBe(
      true
    )
    expect(taken.filter((step) => SLOW.test(step))).toEqual([])
    db.close()
  })
})
