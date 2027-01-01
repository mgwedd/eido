import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { beforeEach, describe, expect, test } from "vitest"
import {
  SCHEMA_VERSION,
  countMatches,
  getCursor,
  getDocumentType,
  ingestBatch,
  openIndex,
  search,
  setDocumentType,
} from "./index"
import type { IndexedDocument } from "./index"
import { OCCURRED_AT } from "./heads"
import { inPeriod, prepareSearch } from "./search"
import type { Period } from "./search"
import { soundex, tokenize, withinOneEdit } from "./text"
import { MIGRATIONS } from "./schema"

const sha = (s: string): string => createHash("sha256").update(s).digest("hex")

function doc(id: string, over: Partial<IndexedDocument> = {}): IndexedDocument {
  return {
    sha256: sha(id),
    source: "gmail",
    sourceRef: `ref-${id}`,
    mime: "message/rfc822",
    body: "",
    ...over,
  }
}

/** A moment in UTC as a limit on a search. */
const bound = (at: string) => ({ at: at.slice(0, 19), day: at.slice(0, 10) })

let db: DatabaseSync
const ingest = (documents: IndexedDocument[], nextCursor = "c1") =>
  ingestBatch(db, {
    connector: "gmail",
    stream: "inbox",
    documents,
    heads: documents
      .filter((document) => document.source === "files")
      .map((document) => ({
        source: document.source,
        sourceRef: document.sourceRef,
        sha256: document.sha256,
      })),
    nextCursor,
  })

beforeEach(() => {
  db = openIndex(":memory:")
})

describe("schema", () => {
  test("sets the schema version", () => {
    expect(db.prepare("PRAGMA user_version").get()?.["user_version"]).toBe(
      SCHEMA_VERSION
    )
  })

  test("rejects a database from a newer version", () => {
    const path = join(mkdtempSync(join(tmpdir(), "eido-idx-")), "t.db")
    const first = openIndex(path)
    first.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
    first.close()
    const before = readFileSync(path)
    expect(() => openIndex(path)).toThrow(/newer/)
    expect(readFileSync(path).equals(before)).toBe(true)
  })

  test("reopening an existing current-version database keeps its data", () => {
    const path = join(mkdtempSync(join(tmpdir(), "eido-idx-")), "t.db")
    const a = openIndex(path)
    ingestBatch(a, {
      connector: "c",
      stream: "s",
      documents: [doc("x", { body: "hello" })],
      nextCursor: "1",
    })
    a.close()
    const b = openIndex(path)
    expect(countMatches(b, { text: "hello" })).toBe(1)
    b.close()
  })

  test("migration hides legacy Drive rows until a fresh listing rebuilds their heads", () => {
    const path = join(mkdtempSync(join(tmpdir(), "eido-idx-")), "legacy.db")
    const legacy = new DatabaseSync(path)
    legacy.exec("PRAGMA foreign_keys = ON")
    for (const migration of MIGRATIONS.slice(0, 4)) legacy.exec(migration)
    legacy.exec("PRAGMA user_version = 4")
    const insert = legacy.prepare(
      `INSERT INTO documents (sha256, source, source_ref, mime, ingested_at)
       VALUES (?, ?, ?, 'text/plain', ?)`
    )
    const text = legacy.prepare(
      "INSERT INTO document_text (sha256, body) VALUES (?, ?)"
    )
    for (const [id, source, ref, body] of [
      ["old", "drive", "file-1", "oldmarker"],
      ["new", "drive", "file-1", "newmarker"],
      ["mail", "gmail", "msg-1", "mailmarker"],
    ] as const) {
      const digest = sha(id)
      insert.run(digest, source, ref, "2025-01-01T00:00:00.000Z")
      text.run(digest, body)
    }
    legacy
      .prepare(
        "INSERT INTO cursors (connector, stream, cursor, updated_at) VALUES ('drive', 'files', 'stale', ?)"
      )
      .run("2025-01-01T00:00:00.000Z")
    legacy.close()

    const migrated = openIndex(path)
    expect(countMatches(migrated, { text: "oldmarker" })).toBe(0)
    expect(countMatches(migrated, { text: "newmarker" })).toBe(0)
    expect(countMatches(migrated, { text: "mailmarker" })).toBe(1)
    expect(getCursor(migrated, "drive", "files")).toBeNull()
    expect(
      migrated
        .prepare(
          "SELECT sha256 FROM document_heads WHERE source = 'drive' AND source_ref = 'file-1'"
        )
        .get()?.["sha256"]
    ).toBeNull()
    migrated.close()
  })

  test("migration reads sent mail and all of Proton's through again, and nothing else", () => {
    const path = join(mkdtempSync(join(tmpdir(), "eido-idx-")), "sent.db")
    const before = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 27)) before.exec(migration)
    before.exec("PRAGMA user_version = 27")
    const put = before.prepare(
      "INSERT INTO cursors (connector, stream, cursor, updated_at) VALUES (?, ?, '9', 'now')"
    )
    const kept = [
      ["gmail", "INBOX"],
      ["gmail", "sent-complete"],
      ["proton", "INBOX"],
      ["proton", "sent-from:owner@example.net"],
    ]
    for (const [connector = "", stream = ""] of [
      ...kept,
      ["gmail", "SENT"],
      ["proton", "Sent"],
    ])
      put.run(connector, stream)
    before.close()

    const after = openIndex(path)
    expect(
      after
        .prepare(
          "SELECT connector, stream, cursor FROM cursors ORDER BY connector, stream"
        )
        .all()
        .map((row) => [row["connector"], row["stream"], row["cursor"]])
    ).toEqual([
      ["gmail", "INBOX", "9"],
      ["gmail", "sent-complete", "9"],
      ["proton", "INBOX", "0"],
      ["proton", "sent-from:owner@example.net", "9"],
    ])
    after.close()
  })

  test("current Drive heads and tombstones survive restart", () => {
    const path = join(mkdtempSync(join(tmpdir(), "eido-idx-")), "heads.db")
    const first = openIndex(path)
    const old = doc("drive-old", {
      source: "drive",
      sourceRef: "file-1",
      body: "oldmarker",
    })
    const current = doc("drive-current", {
      source: "drive",
      sourceRef: "file-1",
      body: "currentmarker",
    })
    ingestBatch(first, {
      connector: "drive",
      stream: "files",
      documents: [old, current],
      heads: [{ source: "drive", sourceRef: "file-1", sha256: current.sha256 }],
      nextCursor: "current",
    })
    first.close()

    const reopened = openIndex(path)
    expect(countMatches(reopened, { text: "oldmarker" })).toBe(0)
    expect(countMatches(reopened, { text: "currentmarker" })).toBe(1)
    ingestBatch(reopened, {
      connector: "drive",
      stream: "files",
      documents: [],
      heads: [{ source: "drive", sourceRef: "file-1", sha256: null }],
      nextCursor: "removed",
    })
    reopened.close()

    const removed = openIndex(path)
    expect(countMatches(removed, { text: "currentmarker" })).toBe(0)
    expect(getCursor(removed, "drive", "files")?.cursor).toBe("removed")
    removed.close()
  })

  test("documents are immutable", () => {
    ingest([doc("a", { body: "x" })])
    expect(() => db.exec("UPDATE documents SET mime = 'x'")).toThrow(
      /immutable/
    )
    expect(() => db.exec("DELETE FROM documents")).toThrow(/immutable/)
    expect(() => db.exec("UPDATE document_text SET body = 'y'")).toThrow(
      /immutable/
    )
    expect(() => db.exec("DELETE FROM document_text")).toThrow(/immutable/)
  })
})

describe("ingestBatch and cursors", () => {
  test("re-ingesting the same batch is idempotent", () => {
    const batch = [doc("a", { body: "one" }), doc("b", { body: "two" })]
    expect(ingest(batch)).toEqual({
      inserted: 2,
      skipped: 0,
      pagesStored: 0,
      bodiesFilled: 0,
      uidvalidityChanged: false,
    })
    expect(ingest(batch, "c2")).toEqual({
      inserted: 0,
      skipped: 2,
      pagesStored: 0,
      bodiesFilled: 0,
      uidvalidityChanged: false,
    })
    expect(db.prepare("SELECT COUNT(*) AS n FROM documents").get()?.["n"]).toBe(
      2
    )
    expect(getCursor(db, "gmail", "inbox")?.cursor).toBe("c2")
  })

  test("backfills parser-confirmed pages on a matching reparse, once", () => {
    const legacy = doc("legacy-pdf", {
      mime: "application/pdf",
      body: "page one\npage two",
    })
    expect(ingest([legacy]).pagesStored).toBe(0)
    const reparsed = {
      ...legacy,
      pages: [
        { page: 1, text: "page one" },
        { page: 2, text: "page two" },
      ],
    }

    expect(ingest([reparsed])).toEqual({
      inserted: 0,
      skipped: 1,
      pagesStored: 2,
      bodiesFilled: 0,
      uidvalidityChanged: false,
    })
    expect(ingest([reparsed]).pagesStored).toBe(0)
    expect(
      db
        .prepare(
          "SELECT page, text FROM document_pages WHERE sha256 = ? ORDER BY page"
        )
        .all(legacy.sha256)
    ).toEqual([
      { page: 1, text: "page one" },
      { page: 2, text: "page two" },
    ])

    const mismatchedSource = { ...reparsed, sourceRef: "different-source" }
    expect(ingest([mismatchedSource]).pagesStored).toBe(0)
    expect(
      db
        .prepare("SELECT COUNT(*) AS n FROM document_pages WHERE sha256 = ?")
        .get(legacy.sha256)?.["n"]
    ).toBe(2)
  })

  test("records each page's range in the stored body, on first ingest and on backfill", () => {
    const body = "page one\npage two"
    const fresh = doc("paged", {
      mime: "application/pdf",
      body,
      pages: [
        { page: 1, text: "page one" },
        { page: 2, text: "page two" },
      ],
    })
    ingest([fresh])
    const ranges = () =>
      db
        .prepare(
          "SELECT sha256, page, start_offset, end_offset FROM document_pages ORDER BY sha256, page"
        )
        .all()
        .map((r) => [r["page"], r["start_offset"], r["end_offset"]])
    expect(ranges()).toEqual([
      [1, 0, 8],
      [2, 9, 17],
    ])
    const legacy = doc("backfilled", { mime: "application/pdf", body })
    ingest([legacy])
    ingest([{ ...legacy, pages: [{ page: 1, text: "page two" }] }])
    const backfilled = db
      .prepare(
        "SELECT start_offset, end_offset FROM document_pages WHERE sha256 = ?"
      )
      .get(legacy.sha256)
    expect(backfilled).toEqual({ start_offset: 9, end_offset: 17 })
  })

  test("a page the body does not hold is stored without a range", () => {
    const orphan = doc("orphan", {
      mime: "application/pdf",
      body: "body text",
      pages: [{ page: 1, text: "not in the body" }],
    })
    ingest([orphan])
    expect(
      db
        .prepare(
          "SELECT start_offset, end_offset FROM document_pages WHERE sha256 = ?"
        )
        .get(orphan.sha256)
    ).toEqual({ start_offset: null, end_offset: null })
  })

  describe("filling the empty body of a legacy PDF", () => {
    const pages = [
      { page: 1, text: "zirconium ledger" },
      { page: 2, text: "anomaly found" },
    ]
    const bodyOf = (d: IndexedDocument) =>
      db
        .prepare("SELECT body FROM document_text WHERE sha256 = ?")
        .get(d.sha256)?.["body"]
    const ranges = (d: IndexedDocument) =>
      db
        .prepare(
          "SELECT page, start_offset, end_offset FROM document_pages WHERE sha256 = ? ORDER BY page"
        )
        .all(d.sha256)
    const found = (text: string) =>
      search(db, { text, fuzzy: false }).map((hit) => hit.sha256)

    test("a reparse fills an empty body once, makes it searchable and stores page ranges", () => {
      const legacy = doc("legacy-fill", { mime: "application/pdf" })
      ingest([legacy])
      expect(found("zirconium")).toEqual([])

      const reparsed = {
        ...legacy,
        body: "zirconium ledger\nanomaly found",
        pages,
      }
      expect(ingest([reparsed])).toEqual({
        inserted: 0,
        skipped: 1,
        pagesStored: 2,
        bodiesFilled: 1,
        uidvalidityChanged: false,
      })

      expect(bodyOf(legacy)).toBe("zirconium ledger\nanomaly found")
      expect(found("zirconium")).toEqual([legacy.sha256])
      expect(found("anomaly")).toEqual([legacy.sha256])
      expect(ranges(legacy)).toEqual([
        { page: 1, start_offset: 0, end_offset: 16 },
        { page: 2, start_offset: 17, end_offset: 30 },
      ])
      // Filled once: the same reparse again changes nothing.
      expect(ingest([reparsed])).toMatchObject({
        pagesStored: 0,
        bodiesFilled: 0,
      })
      expect(found("zirconium")).toEqual([legacy.sha256])
    })

    test("a body that is not empty is never rewritten, by a reparse or by a direct update", () => {
      const stored = doc("kept", {
        mime: "application/pdf",
        body: "original words",
      })
      ingest([stored])

      expect(
        ingest([
          {
            ...stored,
            body: "different words",
            pages: [{ page: 1, text: "different words" }],
          },
        ]).bodiesFilled
      ).toBe(0)
      expect(bodyOf(stored)).toBe("original words")
      expect(() =>
        db.exec("UPDATE document_text SET body = 'rewritten'")
      ).toThrow(/immutable/)
      expect(bodyOf(stored)).toBe("original words")
      expect(found("original")).toEqual([stored.sha256])
      expect(found("different")).toEqual([])
    })

    test("a reparse that read no text leaves the body empty", () => {
      const legacy = doc("scanned", { mime: "application/pdf" })
      ingest([legacy])
      expect(
        ingest([{ ...legacy, pages: [{ page: 1, text: "" }] }]).bodiesFilled
      ).toBe(0)
      expect(bodyOf(legacy)).toBe("")
    })

    test("only the body may change: filling cannot rewrite the title or headers, or empty a body", () => {
      const legacy = doc("columns", {
        mime: "application/pdf",
        title: "report.pdf",
        headers: { attachmentOf: "<m@example.com>" },
      })
      ingest([legacy])
      expect(() =>
        db.exec("UPDATE document_text SET body = 'text', title = 'other'")
      ).toThrow(/immutable/)
      expect(() =>
        db.exec("UPDATE document_text SET body = 'text', attachment_of = 'x'")
      ).toThrow(/immutable/)
      expect(() =>
        db.exec("UPDATE document_text SET body = 'text', occurred_at = 't'")
      ).toThrow(/immutable/)
      expect(bodyOf(legacy)).toBe("")
      db.exec("UPDATE document_text SET body = 'text'")
      expect(() => db.exec("UPDATE document_text SET body = ''")).toThrow(
        /immutable/
      )
      expect(bodyOf(legacy)).toBe("text")
    })

    test("pages stored by an earlier reparse get their ranges when the body is filled", () => {
      const legacy = doc("pages-first", { mime: "application/pdf" })
      ingest([legacy])
      // The state the page-only reparse left: pages with no range, body still empty.
      expect(ingest([{ ...legacy, pages }]).bodiesFilled).toBe(0)
      expect(ranges(legacy)).toEqual([
        { page: 1, start_offset: null, end_offset: null },
        { page: 2, start_offset: null, end_offset: null },
      ])

      const result = ingest([
        { ...legacy, body: "zirconium ledger\nanomaly found", pages },
      ])

      expect(result).toMatchObject({ pagesStored: 0, bodiesFilled: 1 })
      expect(ranges(legacy)).toEqual([
        { page: 1, start_offset: 0, end_offset: 16 },
        { page: 2, start_offset: 17, end_offset: 30 },
      ])
      expect(found("zirconium")).toEqual([legacy.sha256])
    })

    test("a stored page's number, text and an existing range stay immutable", () => {
      const fresh = doc("fresh-pages", {
        mime: "application/pdf",
        body: "one two",
        pages: [{ page: 1, text: "one two" }],
      })
      ingest([fresh])
      expect(() =>
        db.exec("UPDATE document_pages SET start_offset = 1, end_offset = 3")
      ).toThrow(/immutable/)
      expect(() => db.exec("UPDATE document_pages SET text = 'x'")).toThrow(
        /immutable/
      )
      const orphan = doc("orphan-pages", { mime: "application/pdf" })
      ingest([orphan])
      ingest([{ ...orphan, pages: [{ page: 1, text: "one" }] }])
      expect(() =>
        db.exec(
          `UPDATE document_pages SET start_offset = 0, end_offset = 3, text = 'two'
           WHERE sha256 = '${orphan.sha256}'`
        )
      ).toThrow(/immutable/)
      expect(() =>
        db.exec(
          `UPDATE document_pages SET start_offset = 3, end_offset = 3
           WHERE sha256 = '${orphan.sha256}'`
        )
      ).toThrow(/immutable/)
    })
  })

  test("a half-set or empty page range is rejected", () => {
    const parent = doc("p")
    ingest([parent])
    const insert = (start: number | null, end: number | null) =>
      db
        .prepare(
          "INSERT INTO document_pages (sha256, page, text, start_offset, end_offset) VALUES (?, 1, 't', ?, ?)"
        )
        .run(parent.sha256, start, end)
    expect(() => insert(0, null)).toThrow(/non-empty range/)
    expect(() => insert(5, 5)).toThrow(/non-empty range/)
  })

  test("migrating a v10 database keeps stored pages with no range", () => {
    const path = join(mkdtempSync(join(tmpdir(), "eido-idx-")), "pages.db")
    const legacy = new DatabaseSync(path)
    legacy.exec("PRAGMA foreign_keys = ON")
    MIGRATIONS.slice(0, 10).forEach((m, i) => {
      legacy.exec(m)
      legacy.exec(`PRAGMA user_version = ${i + 1}`)
    })
    legacy.exec(
      `INSERT INTO documents (sha256, source, source_ref, mime, ingested_at) VALUES ('old', 'gmail', 'r', 'application/pdf', 't');
       INSERT INTO document_text (sha256, body) VALUES ('old', 'page one');
       INSERT INTO document_pages (sha256, page, text) VALUES ('old', 1, 'page one');`
    )
    legacy.close()
    const migrated = openIndex(path)
    expect(
      migrated
        .prepare("SELECT start_offset, end_offset FROM document_pages")
        .get()
    ).toEqual({ start_offset: null, end_offset: null })
    migrated.close()
  })

  test("migrating a v17 database lets its empty-bodied PDF be filled and found", () => {
    const path = join(mkdtempSync(join(tmpdir(), "eido-idx-")), "fill.db")
    const legacy = new DatabaseSync(path)
    legacy.exec("PRAGMA foreign_keys = ON")
    MIGRATIONS.slice(0, 17).forEach((m, i) => {
      legacy.exec(m)
      legacy.exec(`PRAGMA user_version = ${i + 1}`)
    })
    legacy.exec(
      `INSERT INTO documents (sha256, source, source_ref, mime, ingested_at) VALUES ('old', 'gmail', 'r', 'application/pdf', 't');
       INSERT INTO document_text (sha256, body) VALUES ('old', '');`
    )
    legacy.close()
    const migrated = openIndex(path)
    expect(countMatches(migrated, { text: "zirconium", fuzzy: false })).toBe(0)
    migrated.exec("UPDATE document_text SET body = 'zirconium ledger'")
    expect(countMatches(migrated, { text: "zirconium", fuzzy: false })).toBe(1)
    migrated.close()
  })

  test("migrating a v19 database adds collections and leaves its documents searchable", () => {
    const path = join(mkdtempSync(join(tmpdir(), "eido-idx-")), "coll.db")
    const legacy = new DatabaseSync(path)
    legacy.exec("PRAGMA foreign_keys = ON")
    MIGRATIONS.slice(0, 19).forEach((m, i) => {
      legacy.exec(m)
      legacy.exec(`PRAGMA user_version = ${i + 1}`)
    })
    legacy.exec(
      `INSERT INTO documents (sha256, source, source_ref, mime, ingested_at) VALUES ('old', 'gmail', 'r', 'text/plain', 't');
       INSERT INTO document_text (sha256, body) VALUES ('old', 'zirconium ledger');`
    )
    legacy.close()
    const migrated = openIndex(path)
    expect(
      migrated.prepare("PRAGMA user_version").get()?.["user_version"]
    ).toBe(SCHEMA_VERSION)
    expect(
      search(migrated, { text: "zirconium" }).map((h) => h.sha256)
    ).toEqual(["old"])
    migrated.exec(
      `INSERT INTO collections (id, name, created_at) VALUES ('c1', 'Taxes', 't');
       INSERT INTO collection_members (collection_id, sha256, added_at) VALUES ('c1', 'old', 't');`
    )
    expect(
      search(migrated, { text: "zirconium", collectionId: "c1" }).map(
        (h) => h.sha256
      )
    ).toEqual(["old"])
    migrated.close()
  })

  test("migrating a v32 database keeps the drafts of mail and of open conversations only", () => {
    const path = join(mkdtempSync(join(tmpdir(), "eido-idx-")), "drafts.db")
    const legacy = new DatabaseSync(path)
    legacy.exec("PRAGMA foreign_keys = ON")
    MIGRATIONS.slice(0, 32).forEach((m, i) => {
      legacy.exec(m)
      legacy.exec(`PRAGMA user_version = ${i + 1}`)
    })
    const open = "iMessage;-;+15555550123"
    const textKey = (chat: string) =>
      JSON.stringify(["messages", "e1", `messages:${chat}`])
    const mailKey = JSON.stringify(["gmail", "e1", "t-1"])
    legacy.exec(
      `INSERT INTO message_chats (chat, history) VALUES ('${open}', 'done');
       CREATE TABLE reply_drafts (thread_key TEXT PRIMARY KEY, obligation_id INTEGER NOT NULL, intent_id TEXT NOT NULL, created_at TEXT NOT NULL);`
    )
    const add = legacy.prepare("INSERT INTO reply_drafts VALUES (?, ?, ?, 't')")
    add.run(mailKey, 1, "int_mail")
    add.run("not json", 2, "int_old")
    add.run(textKey(open), 3, "int_open")
    add.run(textKey("iMessage;-;+15555550166"), 4, "int_closed")
    legacy.close()

    const migrated = openIndex(path)
    const drafts = () =>
      migrated
        .prepare(
          "SELECT thread_key, chat, obligation_id, intent_id FROM reply_drafts ORDER BY obligation_id"
        )
        .all()
        .map((row) => Object.values(row))
    expect(drafts()).toEqual([
      [mailKey, null, 1, "int_mail"],
      ["not json", null, 2, "int_old"],
      [textKey(open), open, 3, "int_open"],
    ])
    migrated.exec("DELETE FROM message_chats")
    expect(drafts().map(([, , id]) => id)).toEqual([1, 2])
    migrated.close()
  })

  test("collection names are unique ignoring case", () => {
    db.exec(
      "INSERT INTO collections (id, name, created_at) VALUES ('a', 'Taxes', 't')"
    )
    expect(() =>
      db.exec(
        "INSERT INTO collections (id, name, created_at) VALUES ('b', 'TAXES', 't')"
      )
    ).toThrow(/UNIQUE/)
  })

  test("a collection member must be an indexed document of an existing collection", () => {
    db.exec(
      "INSERT INTO collections (id, name, created_at) VALUES ('a', 'Taxes', 't')"
    )
    expect(() =>
      db.exec(
        "INSERT INTO collection_members (collection_id, sha256, added_at) VALUES ('a', 'nope', 't')"
      )
    ).toThrow(/FOREIGN KEY/)
    ingest([doc("x", { body: "hello" })])
    expect(() =>
      db.exec(
        `INSERT INTO collection_members (collection_id, sha256, added_at) VALUES ('missing', '${sha("x")}', 't')`
      )
    ).toThrow(/FOREIGN KEY/)
  })

  describe("collection scope", () => {
    const member = (collection: string, id: string, removed?: string) =>
      db
        .prepare(
          "INSERT INTO collection_members (collection_id, sha256, added_at, removed_at) VALUES (?, ?, 't', ?)"
        )
        .run(collection, sha(id), removed ?? null)

    beforeEach(() => {
      ingest([
        doc("in", { body: "quarterly invoice", title: "In" }),
        doc("removed", { body: "quarterly invoice", title: "Removed" }),
        doc("other", { body: "quarterly invoice", title: "Other" }),
        doc("outside", { body: "quarterly invoice", title: "Outside" }),
      ])
      db.exec(
        `INSERT INTO collections (id, name, created_at) VALUES ('c1', 'One', 't'), ('c2', 'Two', 't')`
      )
      member("c1", "in")
      member("c1", "removed", "later")
      member("c2", "other")
    })

    test("search returns only live members of the collection", () => {
      const hits = search(db, { text: "invoice", collectionId: "c1" })
      expect(hits.map((h) => h.sha256)).toEqual([sha("in")])
    })

    test("countMatches counts only live members of the collection", () => {
      expect(countMatches(db, { text: "invoice", collectionId: "c1" })).toBe(1)
      expect(countMatches(db, { text: "invoice", collectionId: "c2" })).toBe(1)
    })

    test("a collection with no live members, or an unknown one, matches nothing", () => {
      expect(countMatches(db, { text: "invoice", collectionId: "nope" })).toBe(
        0
      )
      expect(search(db, { text: "invoice", collectionId: "nope" })).toEqual([])
    })

    test("an unscoped query still finds every document", () => {
      expect(countMatches(db, { text: "invoice" })).toBe(4)
    })

    test("membership is live: a document added later is found by the same query", () => {
      expect(countMatches(db, { text: "invoice", collectionId: "c1" })).toBe(1)
      member("c1", "outside")
      expect(countMatches(db, { text: "invoice", collectionId: "c1" })).toBe(2)
    })

    test("the scope combines with the other filters", () => {
      expect(
        countMatches(db, {
          text: "invoice",
          collectionId: "c1",
          source: "drive",
        })
      ).toBe(0)
      expect(
        countMatches(db, {
          text: "invoice",
          collectionId: "c1",
          source: "gmail",
        })
      ).toBe(1)
    })
  })

  test("returns null cursor when none stored", () => {
    expect(getCursor(db, "gmail", "inbox")).toBeNull()
  })

  test("a failing batch rolls back documents and cursor", () => {
    ingest([doc("a", { body: "kept" })], "c1")
    const bad = doc("b", {
      body: "lost",
      content: new TextEncoder().encode("different"),
    })
    expect(() => ingest([doc("c", { body: "also lost" }), bad], "c2")).toThrow(
      /mismatch/
    )
    expect(db.prepare("SELECT COUNT(*) AS n FROM documents").get()?.["n"]).toBe(
      1
    )
    expect(countMatches(db, { text: "lost" })).toBe(0)
    expect(getCursor(db, "gmail", "inbox")?.cursor).toBe("c1")
  })

  test("a bad head rolls back its document and cursor together", () => {
    ingest([doc("kept", { body: "keptmarker" })], "c1")
    const added = doc("new", {
      source: "drive",
      sourceRef: "file-1",
      body: "newmarker",
    })
    expect(() =>
      ingestBatch(db, {
        connector: "gmail",
        stream: "inbox",
        documents: [added],
        heads: [
          { source: "drive", sourceRef: "wrong-file", sha256: added.sha256 },
        ],
        nextCursor: "c2",
      })
    ).toThrow("document head source mismatch")
    expect(countMatches(db, { text: "newmarker" })).toBe(0)
    expect(getCursor(db, "gmail", "inbox")?.cursor).toBe("c1")
  })

  test("accepts matching content bytes", () => {
    const content = new TextEncoder().encode("abc")
    const d = doc("abc", { body: "abc", content })
    d.sha256 = createHash("sha256").update(content).digest("hex")
    expect(ingest([d]).inserted).toBe(1)
  })

  test("changed uidvalidity keeps the old cursor and writes nothing", () => {
    ingestBatch(db, {
      connector: "p",
      stream: "inbox",
      documents: [doc("a", { body: "x" })],
      nextCursor: "7",
      uidvalidity: "1",
    })
    const r = ingestBatch(db, {
      connector: "p",
      stream: "inbox",
      documents: [doc("b", { body: "y" })],
      nextCursor: "9",
      uidvalidity: "2",
    })
    expect(r).toEqual({
      inserted: 0,
      skipped: 0,
      pagesStored: 0,
      bodiesFilled: 0,
      uidvalidityChanged: true,
    })
    expect(getCursor(db, "p", "inbox")).toEqual({
      cursor: "7",
      uidvalidity: "1",
    })
    expect(db.prepare("SELECT COUNT(*) AS n FROM documents").get()?.["n"]).toBe(
      1
    )
  })

  test("same uidvalidity advances the cursor", () => {
    ingestBatch(db, {
      connector: "p",
      stream: "i",
      documents: [],
      nextCursor: "1",
      uidvalidity: "1",
    })
    ingestBatch(db, {
      connector: "p",
      stream: "i",
      documents: [],
      nextCursor: "2",
      uidvalidity: "1",
    })
    expect(getCursor(db, "p", "i")).toEqual({ cursor: "2", uidvalidity: "1" })
  })

  test("names without end are stored up to a length and a number", () => {
    const many = Array.from({ length: 1200 }, () => ({
      role: "to" as const,
      name: "Bo",
    }))
    ingest([
      doc("h", {
        names: [{ role: "from", name: "ada ".repeat(5000) }, ...many],
      }),
    ])
    expect(
      db
        .prepare(
          "SELECT role, count(*) AS n, max(length(name)) AS longest FROM name_keys GROUP BY role ORDER BY role"
        )
        .all()
    ).toEqual([
      { role: "from", n: 100, longest: 400 },
      { role: "to", n: 499, longest: 2 },
    ])
  })

  test("stores headers, entity id, blob path and skips unusable names", () => {
    ingest([
      doc("h", {
        body: "b",
        entityId: "e1",
        blobPath: "blobs/h",
        headers: {
          messageId: "<m@example.invalid>",
          inReplyTo: "<p@example.invalid>",
          references: ["<p@example.invalid>"],
          threadId: "t1",
          attachmentOf: "x",
        },
        names: [{ role: "from", name: "12345" }],
      }),
    ])
    const row = db.prepare("SELECT * FROM document_text").get()
    expect(row?.["references_json"]).toBe('["<p@example.invalid>"]')
    expect(row?.["thread_id"]).toBe("t1")
    expect(db.prepare("SELECT COUNT(*) AS n FROM name_keys").get()?.["n"]).toBe(
      0
    )
  })
})

describe("search ranking", () => {
  test("repeated term in a short title outranks one mention in a long body; score is monotonic", () => {
    const filler = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ")
    ingest([
      doc("long", {
        title: "Weekly notes",
        body: `${filler} budget ${filler}`,
      }),
      doc("short", { title: "Budget budget budget", body: "see attached" }),
      doc("mid", { title: "Plan", body: "the budget is due" }),
    ])
    const hits = search(db, { text: "budget" })
    expect(hits[0]?.sha256).toBe(sha("short"))
    expect(hits.at(-1)?.sha256).toBe(sha("long"))
    const scores = hits.map((h) => h.score)
    expect(scores).toEqual([...scores].sort((a, b) => b - a))
    expect(new Set(scores).size).toBe(3)
  })

  test("ties break by newest then sha256", () => {
    ingest([
      doc("a", { body: "same text", occurredAt: "2026-01-01T00:00:00Z" }),
      doc("b", { body: "same text", occurredAt: "2026-02-01T00:00:00Z" }),
    ])
    expect(search(db, { text: "same" }).map((h) => h.occurredAt)).toEqual([
      "2026-02-01T00:00:00Z",
      "2026-01-01T00:00:00Z",
    ])
  })

  test("limit, source filter and hit fields", () => {
    ingest([
      doc("a", {
        title: "T",
        body: "alpha",
        occurredAt: "2026-01-01T00:00:00Z",
      }),
      doc("b", { source: "files", body: "alpha" }),
    ])
    expect(search(db, { text: "alpha", limit: 1 })).toHaveLength(1)
    const hits = search(db, { text: "alpha", source: "files" })
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ source: "files", sourceRef: "ref-b" })
    expect(hits[0]).not.toHaveProperty("title")
    expect(search(db, { text: "alpha", source: "gmail" })[0]).toMatchObject({
      title: "T",
      occurredAt: "2026-01-01T00:00:00Z",
    })
  })
})

describe("typo matching", () => {
  beforeEach(() => {
    ingest([
      doc("inv", { body: "Please pay the invoice today" }),
      doc("cat", { body: "the cat sat" }),
    ])
  })

  test("one typo finds the term", () => {
    expect(search(db, { text: "invoce" })).toHaveLength(1)
    expect(search(db, { text: "invocie" })).toHaveLength(1) // transposition
    expect(search(db, { text: "invoicee" })).toHaveLength(1) // insertion
  })

  test("short terms match exactly only", () => {
    expect(search(db, { text: "cot" })).toHaveLength(0)
  })

  test("fuzzy false disables expansion", () => {
    expect(search(db, { text: "invoce", fuzzy: false })).toHaveLength(0)
  })

  // Every one-edit spelling, at the first and last letters too, and nothing further away.
  test.each([
    [
      "harbor",
      [
        "arbor",
        "barbor",
        "charbor",
        "ahrbor",
        "harbro",
        "harbo",
        "harbour",
        "harbors",
      ],
    ],
    ["zoé9", ["zoe", "zoe8", "zoe99", "oze9"]],
    ["ストア店", ["ストア", "スト店", "ストア本", "ストア店舗"]],
  ])("the near spellings of %s", (term, near) => {
    const far = [
      "harb",
      "harborxx",
      "rahbor",
      "hxrbxr",
      "zebra",
      "ストアア店舗",
    ]
    ingest([
      doc("near", { body: near.join(" ") }),
      doc("far", { body: far.join(" ") }),
    ])
    const { terms } = prepareSearch(db, { text: term })
    expect([...terms].sort()).toEqual(
      [tokenize(term).join(""), ...near.flatMap(tokenize)].sort()
    )
  })

  test("finds the spellings a look at every indexed term finds, in the same order", () => {
    let seed = 11
    const pick = (max: number): number =>
      (seed = (seed * 48_271) % 2_147_483_647) % max
    const word = (): string =>
      Array.from({ length: 3 + pick(4) }, () => "abcé7"[pick(5)]).join("")
    ingest(
      Array.from({ length: 40 }, (_, i) =>
        doc(`r${String(i)}`, {
          body: Array.from({ length: 30 }, word).join(" "),
        })
      )
    )
    const vocabulary = db
      .prepare("SELECT term FROM document_vocab")
      .all()
      .map((row) => String(row["term"]))
    const queries = Array.from({ length: 40 }, word).filter(
      (w) => w.length >= 4
    )
    const expected = queries.map((q) => {
      const term = tokenize(q)[0] ?? ""
      return [
        term,
        ...vocabulary.filter((v) => v !== term && withinOneEdit(term, v)),
      ]
    })
    expect(
      queries.map((text) => [...prepareSearch(db, { text }).terms])
    ).toEqual(expected)
  })

  test("a prepared query ranks, counts and names its terms as separate searches do", () => {
    const prepared = prepareSearch(db, { text: "invoce" })
    const [hit] = search(db, { text: "invoce" })
    const { snippets, ...ranked } = hit ?? { snippets: [] }
    expect(snippets).toHaveLength(1)
    expect(prepared.ranked()).toEqual([ranked])
    expect(prepared.count()).toBe(1)
    expect(prepared.terms).toEqual(new Set(["invoce", "invoice"]))
    const empty = prepareSearch(db, { text: "?!" })
    expect([
      empty.ranked(),
      empty.hits(),
      empty.count(),
      empty.terms.size,
    ]).toEqual([[], [], 0, 0])
  })

  test("two typos do not match", () => {
    expect(search(db, { text: "invxxce" })).toHaveLength(0)
  })

  test("edit distance helper", () => {
    expect(withinOneEdit("abc", "abc")).toBe(true)
    expect(withinOneEdit("abc", "abd")).toBe(true)
    expect(withinOneEdit("abc", "acb")).toBe(true)
    expect(withinOneEdit("abc", "xbc")).toBe(true)
    expect(withinOneEdit("abcd", "abd")).toBe(true)
    expect(withinOneEdit("abc", "abcd")).toBe(true)
    expect(withinOneEdit("abc", "xyz")).toBe(false)
    expect(withinOneEdit("abc", "abxyz")).toBe(false)
    expect(withinOneEdit("abcd", "abdc")).toBe(true)
    expect(withinOneEdit("abcd", "abxy")).toBe(false)
  })
})

describe("sound-alike names", () => {
  beforeEach(() => {
    ingest([
      doc("smith", {
        body: "Lunch on Friday?",
        names: [
          { role: "from", name: "John Smith" },
          { role: "to", name: "Ana Díaz" },
        ],
      }),
      doc("brown", {
        body: "Lunch on Friday?",
        names: [{ role: "from", name: "Joan Brown" }],
      }),
    ])
  })

  test("Jon Smyth finds John Smith and not Joan Brown", () => {
    const hits = search(db, { text: "Jon Smyth" })
    expect(hits.map((h) => h.sha256)).toEqual([sha("smith")])
    expect(hits[0]?.snippets).toEqual([])
    expect(countMatches(db, { text: "Jon Smyth" })).toBe(1)
  })

  test("combines with word terms and filters", () => {
    expect(
      search(db, { text: "Jon lunch" })
        .map((h) => h.sha256)
        .sort()
    ).toEqual([sha("brown"), sha("smith")].sort())
    expect(search(db, { text: "Smyth lunch", source: "gmail" })).toHaveLength(1)
    expect(
      search(db, { text: "Smyth", after: bound("2030-01-01T00:00:00Z") })
    ).toHaveLength(0)
  })

  test("accented names are keyed", () => {
    expect(search(db, { text: "Diaz" })).toHaveLength(1)
  })

  test("soundex", () => {
    expect(soundex("Robert")).toBe("R163")
    expect(soundex("Ashcraft")).toBe("A261")
    expect(soundex("Tymczak")).toBe("T522")
    expect(soundex("Lee")).toBe("L000")
    expect(soundex("123")).toBeNull()
  })
})

describe("date filters", () => {
  beforeEach(() => {
    ingest([
      doc("d1", { body: "memo", occurredAt: "2026-03-01T00:00:00Z" }),
      doc("d2", { body: "memo", occurredAt: "2026-04-01T00:00:00Z" }),
      doc("undated", { body: "memo" }),
      doc("blank", { body: "memo", occurredAt: "" }),
    ])
  })
  const refs = (q: Period) => {
    const found = search(db, { text: "memo", ...q })
      .map((h) => h.sourceRef)
      .sort()
    const all = db
      .prepare(
        `SELECT d.source_ref AS ref, ${OCCURRED_AT} AS at
         FROM documents d JOIN document_text t ON t.sha256 = d.sha256`
      )
      .all()
    const inCode = all
      .filter(({ at }) => inPeriod(typeof at === "string" ? at : undefined, q))
      .map(({ ref }) => String(ref))
      .sort()
    // A question from outside picks in code what a search picks in SQL.
    expect(inCode).toEqual(found)
    return found
  }

  test("after is inclusive, before is exclusive, undated excluded", () => {
    expect(refs({})).toEqual(["ref-blank", "ref-d1", "ref-d2", "ref-undated"])
    expect(refs({ after: bound("2026-03-01T00:00:00Z") })).toEqual([
      "ref-d1",
      "ref-d2",
    ])
    expect(refs({ after: bound("2026-03-01T00:00:01Z") })).toEqual(["ref-d2"])
    expect(refs({ before: bound("2026-04-01T00:00:00Z") })).toEqual(["ref-d1"])
    expect(refs({ before: bound("2026-04-01T00:00:01Z") })).toEqual([
      "ref-d1",
      "ref-d2",
    ])
    expect(
      refs({
        after: bound("2026-03-01T00:00:00Z"),
        before: bound("2026-04-01T00:00:00Z"),
      })
    ).toEqual(["ref-d1"])
  })

  test("a document with a day and no time is held to the day, and one with a time to the moment", () => {
    // The owner's December 24 in New York.
    const day = {
      after: { at: "2026-12-24T05:00:00", day: "2026-12-24" },
      before: { at: "2026-12-25T05:00:00", day: "2026-12-25" },
    }
    ingest([
      doc("evening", { body: "memo", occurredAt: "2026-12-25T01:00:00.000Z" }),
      doc("night-before", { body: "memo", occurredAt: "2026-12-24T04:59:59Z" }),
      doc("todo", { body: "memo", occurredAt: "2026-12-24" }),
      doc("todo-after", { body: "memo", occurredAt: "2026-12-25" }),
      // All-day events, written by a Mac in Honolulu and in Tokyo.
      doc("eve", { body: "memo", occurredAt: "2026-12-24T00:00:00-10:00" }),
      doc("noel", { body: "memo", occurredAt: "2026-12-25T00:00:00+09:00" }),
    ])
    for (const [id, start, end] of [
      ["eve", "2026-12-24T00:00:00-10:00", "2026-12-25T00:00:00-10:00"],
      ["noel", "2026-12-25T00:00:00+09:00", "2026-12-26T00:00:00+09:00"],
    ] as const)
      db.prepare(
        `INSERT INTO calendar_event_facts
           (sha256, source, calendar_id, event_id, start_at, end_at, all_day)
         VALUES (?, 'apple-eventkit', 'cal', ?, ?, ?, 1)`
      ).run(sha(id), id, start, end)
    expect(refs(day)).toEqual(["ref-eve", "ref-evening", "ref-todo"])
  })
})

describe("context snippets", () => {
  const lines = (n: number, hits: Record<number, string>) =>
    Array.from({ length: n }, (_, i) => hits[i + 1] ?? `filler ${i + 1}`).join(
      "\n"
    )

  test("hit on line 6 of 12 returns lines 4 to 8", () => {
    ingest([doc("a", { body: lines(12, { 6: "the needle is here" }) })])
    const [hit] = search(db, { text: "needle" })
    expect(hit?.snippets).toHaveLength(1)
    const s = hit?.snippets[0]
    expect(s?.fromLine).toBe(4)
    expect(s?.lines.map((l) => l.n)).toEqual([4, 5, 6, 7, 8])
    expect(s?.lines.filter((l) => l.hit).map((l) => l.n)).toEqual([6])
  })

  test("two hits within 4 lines merge", () => {
    ingest([doc("a", { body: lines(12, { 5: "needle", 8: "needle" }) })])
    const snippets = search(db, { text: "needle" })[0]?.snippets
    expect(snippets).toHaveLength(1)
    expect(snippets?.[0]?.lines.map((l) => l.n)).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10,
    ])
  })

  test("distant hits stay separate", () => {
    ingest([doc("a", { body: lines(20, { 2: "needle", 15: "needle" }) })])
    expect(
      search(db, { text: "needle" })[0]?.snippets.map((s) => s.fromLine)
    ).toEqual([1, 13])
  })

  test("hit on line 1 returns lines 1 to 3", () => {
    ingest([doc("a", { body: lines(12, { 1: "needle" }) })])
    expect(
      search(db, { text: "needle" })[0]?.snippets[0]?.lines.map((l) => l.n)
    ).toEqual([1, 2, 3])
  })

  test("title-only hit has no body snippets", () => {
    ingest([doc("a", { title: "needle", body: "nothing here" })])
    expect(search(db, { text: "needle" })[0]?.snippets).toEqual([])
  })
})

describe("malformed queries and counts", () => {
  beforeEach(() => {
    ingest([doc("a", { body: "unbalanced a or near things" })])
  })

  test.each([
    '"unbalanced',
    "a OR",
    "NEAR(",
    "foo*",
    "col:val",
    "((",
    "-x",
    "",
  ])("%j does not throw", (text) => {
    expect(() => search(db, { text })).not.toThrow()
    expect(() => countMatches(db, { text })).not.toThrow()
  })

  test("operators are treated as plain words", () => {
    expect(search(db, { text: '"unbalanced' })).toHaveLength(1)
    expect(search(db, { text: "" })).toEqual([])
    expect(countMatches(db, { text: "" })).toBe(0)
  })

  test("countMatches equals search length for the same filters", () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      doc(`m${i}`, {
        body: "shared term",
        occurredAt: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
      })
    )
    ingest(many)
    const q = {
      text: "shared",
      after: bound("2026-01-05T00:00:00Z"),
      before: bound("2026-01-25T00:00:00Z"),
      source: "gmail",
    }
    expect(countMatches(db, q)).toBe(20)
    expect(search(db, { ...q, limit: 1000 })).toHaveLength(20)
    expect(search(db, { text: "shared" })).toHaveLength(20) // default limit
    expect(countMatches(db, { text: "shared" })).toBe(30)
  })
})

describe("text helpers", () => {
  test("tokenize", () => {
    expect(tokenize("Héllo, Wörld-42!")).toEqual(["hello", "world", "42"])
    expect(tokenize("!!!")).toEqual([])
  })
})

describe("document types", () => {
  const storedDoc = (): string => {
    ingestBatch(db, {
      connector: "c",
      stream: "s",
      documents: [doc("typed", { body: "hello" })],
      nextCursor: "1",
    })
    const row = db.prepare("SELECT sha256 FROM documents").get()
    return String(row?.["sha256"])
  }

  test("a document has no type until one is stored", () => {
    expect(getDocumentType(db, storedDoc())).toBeNull()
  })

  test("stores a type with its source and replaces it with a later one", async () => {
    const id = storedDoc()
    expect(
      await setDocumentType(db, id, { type: " Quote ", source: "model" })
    ).toBe(true)
    expect(getDocumentType(db, id)).toEqual({ type: "Quote", source: "model" })
    await setDocumentType(db, id, { type: "Invoice", source: "user" })
    expect(getDocumentType(db, id)).toEqual({ type: "Invoice", source: "user" })
  })

  test("a model label never replaces a user label", async () => {
    const id = storedDoc()
    await setDocumentType(db, id, { type: "Invoice", source: "user" })
    await setDocumentType(db, id, { type: "Quote", source: "model" })
    expect(getDocumentType(db, id)).toEqual({ type: "Invoice", source: "user" })
    expect(() =>
      db.prepare("UPDATE document_types SET source = 'model'").run()
    ).toThrow(/user label/)
  })

  test("refuses an unknown document, an empty type and an over-long type", async () => {
    const id = storedDoc()
    expect(
      await setDocumentType(db, "f".repeat(64), {
        type: "Quote",
        source: "model",
      })
    ).toBe(false)
    expect(await setDocumentType(db, id, { type: "  ", source: "model" })).toBe(
      false
    )
    expect(
      await setDocumentType(db, id, { type: "x".repeat(101), source: "model" })
    ).toBe(false)
    expect(getDocumentType(db, id)).toBeNull()
  })

  test("a stored type is never deleted and a bad source is rejected", async () => {
    const id = storedDoc()
    await setDocumentType(db, id, { type: "Quote", source: "model" })
    expect(() => db.prepare("DELETE FROM document_types").run()).toThrow(
      /never deleted/
    )
    expect(() =>
      db
        .prepare(
          "INSERT INTO document_types (sha256, type, source, set_at) VALUES (?, 'x', 'guess', 't')"
        )
        .run("e".repeat(64))
    ).toThrow()
  })

  test("migrating a v8 database adds the table and leaves documents untyped", () => {
    const path = join(mkdtempSync(join(tmpdir(), "eido-idx-")), "t.db")
    const legacy = new DatabaseSync(path)
    legacy.exec("PRAGMA foreign_keys = ON")
    MIGRATIONS.slice(0, 8).forEach((m, i) => {
      legacy.exec(m)
      legacy.exec(`PRAGMA user_version = ${i + 1}`)
    })
    legacy.close()
    const migrated = openIndex(path)
    expect(
      migrated.prepare("SELECT count(*) AS n FROM document_types").get()?.["n"]
    ).toBe(0)
    migrated.close()
  })
})
