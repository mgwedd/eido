import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, test } from "vitest"
import {
  CONVERSATION_REMOVED_TEXTS_SQL,
  CONVERSATION_TURN_READERS_SQL,
  CONVERSATION_TURN_ROUTE_SQL,
} from "../conversation/schema"
import { ingestBatch } from "../index/ingest"
import { MIGRATIONS, openIndex, SCHEMA_VERSION } from "../index/schema"
import { openDataPlaneDb } from "../main"
import { createProfileStore } from "../profile/store"
import { LedgerError, openDataDb } from "./index"
import { addDocs, ledgerFixture, sha, testDoc } from "./ledger.test-support"
import { LEDGER_MIGRATIONS, LEDGER_SCHEMA_VERSION } from "./migration"

const tempPath = (): string =>
  join(mkdtempSync(join(tmpdir(), "eido-ledger-")), "data.db")

/** Every table, index and trigger with its SQL: equal dumps mean equal schemas. */
const schemaOf = (db: DatabaseSync): string[] =>
  db
    .prepare(
      "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
    )
    .all()
    .map(
      (r) => `${String(r["type"])} ${String(r["name"])}: ${String(r["sql"])}`
    )

const ledgerVersion = (db: DatabaseSync): number =>
  Number(
    db.prepare("SELECT version FROM ledger_schema WHERE id = 1").get()?.[
      "version"
    ]
  )

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    if (error instanceof LedgerError) return error.code
    throw error
  }
  return "none"
}

/** A file at the #19 schema (index v1 only) holding two documents that have no entity. */
function databaseAtIssue19Schema(path: string): string[] {
  const old = new DatabaseSync(path)
  old.exec(MIGRATIONS[0] ?? "")
  old.exec("PRAGMA user_version = 1")
  const insert = old.prepare(
    `INSERT INTO documents (sha256, source, source_ref, mime, entity_id, ingested_at, blob_path)
     VALUES (?, 'gmail', ?, 'message/rfc822', NULL, '2030-01-01T00:00:00.000Z', ?)`
  )
  insert.run(sha("old-1"), "ref-old-1", "blobs/old-1")
  insert.run(sha("old-2"), "ref-old-2", null)
  old.close()
  return [sha("old-1"), sha("old-2")]
}

/** Upgrade to the index schema and create the entity that will be the default, through #80. */
async function createDefaultEntity(path: string): Promise<string> {
  const db = openIndex(path)
  const profile = createProfileStore(db, { audit: () => Promise.resolve() })
  const entity = await profile.createEntity({
    kind: "personal",
    name: "Test Personal",
    tag: "ME",
  })
  db.close()
  return entity.id
}

describe("migrations", () => {
  test("an empty database and one at the #19 schema end at the same schema; reopening changes nothing", async () => {
    const fresh = openDataDb(tempPath())
    const path = tempPath()
    databaseAtIssue19Schema(path)
    const defaultEntityId = await createDefaultEntity(path)
    const upgraded = openDataDb(path, { defaultEntityId })
    expect(schemaOf(upgraded)).toEqual(schemaOf(fresh))
    expect(ledgerVersion(upgraded)).toBe(LEDGER_SCHEMA_VERSION)
    expect(
      upgraded
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_turns'"
        )
        .get()
    ).toBeDefined()
    const documentsBefore = upgraded
      .prepare("SELECT * FROM documents ORDER BY sha256")
      .all()
    upgraded.close()

    const again = openDataDb(path)
    expect(schemaOf(again)).toEqual(schemaOf(fresh))
    expect(ledgerVersion(again)).toBe(LEDGER_SCHEMA_VERSION)
    expect(
      again.prepare("SELECT * FROM documents ORDER BY sha256").all()
    ).toEqual(documentsBefore)
    again.close()
    fresh.close()
  })

  test("migrating a database that holds documents backfills them with the default entity, then documents are frozen", async () => {
    const path = tempPath()
    const [first, second] = databaseAtIssue19Schema(path)
    const defaultEntityId = await createDefaultEntity(path)
    const db = openDataDb(path, { defaultEntityId })
    expect(
      db
        .prepare("SELECT sha256, entity_id FROM documents ORDER BY sha256")
        .all()
        .map((r) => [r["sha256"], r["entity_id"]])
    ).toEqual([first, second].sort().map((s) => [s, defaultEntityId]))
    expect(() =>
      db.prepare("UPDATE documents SET entity_id = entity_id").run()
    ).toThrow(/documents are immutable/)
    expect(() =>
      db.prepare("UPDATE documents SET mime = 'text/plain'").run()
    ).toThrow(/documents are immutable/)
    expect(() => db.prepare("DELETE FROM documents").run()).toThrow(
      /documents are immutable/
    )
    db.close()
  })

  test("documents without an entity and no default entity: the migration fails and rolls back", () => {
    const path = tempPath()
    databaseAtIssue19Schema(path)
    expect(codeOf(() => openDataDb(path))).toBe("default_entity_required")
    const db = openIndex(path)
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r["name"])
    expect(tables).not.toContain("obligations")
    expect(tables).not.toContain("ledger_schema")
    db.close()
  })

  test("a default entity that does not exist is refused", () => {
    const path = tempPath()
    databaseAtIssue19Schema(path)
    expect(
      codeOf(() => openDataDb(path, { defaultEntityId: "no-such-entity" }))
    ).toBe("entity_not_found")
  })

  test("a database from a newer ledger version is refused before anything is written", () => {
    const path = tempPath()
    const db = openDataDb(path)
    db.exec(
      `UPDATE ledger_schema SET version = ${String(LEDGER_SCHEMA_VERSION + 1)}`
    )
    // An index that is behind would be migrated first, if nothing looked at the ledger before.
    db.exec(`PRAGMA user_version = ${String(SCHEMA_VERSION - 1)}`)
    db.close()
    const before = readFileSync(path)
    expect(codeOf(() => openDataDb(path))).toBe("newer_schema")
    expect(codeOf(() => openDataPlaneDb(path, () => undefined))).toBe(
      "newer_schema"
    )
    expect(readFileSync(path).equals(before)).toBe(true)
  })

  test("a database at ledger v1 migrates: stored rows stay, provenance defaults clean, new checks apply", async () => {
    const path = tempPath()
    const old = openIndex(path)
    const profile = createProfileStore(old, { audit: () => Promise.resolve() })
    const a = await profile.createEntity({
      kind: "property",
      name: "A",
      tag: "A",
    })
    const b = await profile.createEntity({
      kind: "company",
      name: "B",
      tag: "B",
    })
    const [doc = ""] = addDocs(old, [testDoc("v1", { entityId: a.id })])
    old.exec(LEDGER_MIGRATIONS[0] ?? "")
    old.exec("INSERT INTO ledger_schema (id, version) VALUES (1, 1)")
    // Both pass the v1 schema: an impossible date, and an entity unlike the document's.
    const insert = old.prepare(
      `INSERT INTO obligations (entity_id, action, due_at, status, doc_id, source_span)
       VALUES (?, 'Pay', ?, 'open', ?, '{"start":0,"end":3}')`
    )
    insert.run(a.id, "2030-02-30", doc)
    insert.run(b.id, "2030-02-28", doc)
    old.close()

    const db = openDataDb(path)
    expect(ledgerVersion(db)).toBe(LEDGER_SCHEMA_VERSION)
    expect(
      db
        .prepare(
          "SELECT direction, thread_id, anchor_message_id, resolution_reason FROM obligations ORDER BY id"
        )
        .all()
    ).toEqual([
      {
        direction: null,
        thread_id: null,
        anchor_message_id: null,
        resolution_reason: null,
      },
      {
        direction: null,
        thread_id: null,
        anchor_message_id: null,
        resolution_reason: null,
      },
    ])
    expect(
      db
        .prepare(
          "SELECT injection_suspected, injection_reasons FROM obligations ORDER BY id"
        )
        .all()
    ).toEqual([
      { injection_suspected: 0, injection_reasons: "[]" },
      { injection_suspected: 0, injection_reasons: "[]" },
    ])
    expect(
      db
        .prepare("SELECT entity_id, due_at FROM obligations ORDER BY id")
        .all()
        .map((r) => [r["entity_id"], r["due_at"]])
    ).toEqual([
      [a.id, "2030-02-30"],
      [b.id, "2030-02-28"],
    ])
    // Rows stored before the change time existed take their document's ingest time (#481).
    expect(
      db
        .prepare(
          `SELECT o.updated_at AS updated_at, d.ingested_at AS ingested_at
           FROM obligations o JOIN documents d ON d.sha256 = o.doc_id ORDER BY o.id`
        )
        .all()
        .map((r) => [r["updated_at"], r["ingested_at"]])
        .every(
          ([updated, ingested]) => updated === ingested && ingested !== null
        )
    ).toBe(true)
    // A stored row can still change status, and gets no new check on columns it leaves alone.
    db.prepare("UPDATE obligations SET status = 'done' WHERE id = 1").run()
    expect(() =>
      db
        .prepare("UPDATE obligations SET due_at = '2030-13-45' WHERE id = 1")
        .run()
    ).toThrow(/real date/)
    expect(() =>
      db.prepare("UPDATE obligations SET entity_id = ? WHERE id = 1").run(b.id)
    ).toThrow(/document entity/)
    db.close()
  })

  test("the links rebuild keeps stored links and their checks (#576)", async () => {
    const path = tempPath()
    const old = openIndex(path)
    const profile = createProfileStore(old, { audit: () => Promise.resolve() })
    const a = await profile.createEntity({
      kind: "property",
      name: "A",
      tag: "A",
    })
    const [first = "", second = ""] = addDocs(old, [
      testDoc("one", { entityId: a.id }),
      testDoc("two", { entityId: a.id }),
    ])
    const rebuild = LEDGER_MIGRATIONS.findIndex((sql) =>
      sql.includes("CREATE TABLE links_next")
    )
    for (const [i, sql] of LEDGER_MIGRATIONS.slice(0, rebuild).entries()) {
      old.exec(sql)
      old
        .prepare(
          `INSERT INTO ledger_schema (id, version) VALUES (1, ?)
           ON CONFLICT (id) DO UPDATE SET version = excluded.version`
        )
        .run(i + 1)
    }
    old
      .prepare(
        "INSERT INTO links (src, dst, kind, confidence, origin) VALUES (?, ?, 'reply_to', 1, 'header:in-reply-to')"
      )
      .run(`doc:${second}`, `doc:${first}`)
    expect(() =>
      old
        .prepare(
          "INSERT INTO links (src, dst, kind, confidence, origin) VALUES ('txn:acc:1', ?, 'pays', 0.9, 'match')"
        )
        .run(`doc:${first}`)
    ).toThrow(/CHECK/)
    old.close()

    const db = openDataDb(path)
    expect(ledgerVersion(db)).toBe(LEDGER_SCHEMA_VERSION)
    expect(db.prepare("SELECT src, dst, kind FROM links").all()).toEqual([
      { src: `doc:${second}`, dst: `doc:${first}`, kind: "reply_to" },
    ])
    expect(() => db.prepare("UPDATE links SET confidence = 0.5").run()).toThrow(
      /links are immutable/
    )
    expect(() =>
      db
        .prepare(
          "INSERT INTO links (src, dst, kind, confidence, origin) VALUES (?, 'doc:missing', 'thread', 1, 'header:thread-id')"
        )
        .run(`doc:${first}`)
    ).toThrow(/link endpoint does not exist/)
    db.close()
  })

  /** A database as it was before `migration`. */
  function databaseBefore(path: string, migration: string): DatabaseSync {
    const old = openIndex(path)
    const at = LEDGER_MIGRATIONS.indexOf(migration)
    expect(at).toBeGreaterThan(0)
    for (const [i, sql] of LEDGER_MIGRATIONS.slice(0, at).entries()) {
      old.exec(sql)
      old
        .prepare(
          `INSERT INTO ledger_schema (id, version) VALUES (1, ?)
           ON CONFLICT (id) DO UPDATE SET version = excluded.version`
        )
        .run(i + 1)
    }
    return old
  }

  test("an answer that cites a text removed before the upgrade goes with the upgrade", () => {
    const path = tempPath()
    const old = databaseBefore(path, CONVERSATION_REMOVED_TEXTS_SQL)
    old.exec(
      `INSERT INTO document_heads VALUES ('messages', 'gone', NULL, ''), ('drive', 'file', NULL, '');
       INSERT INTO conversations (id, created_at, last_activity_at) VALUES ('c1', '', '');
       INSERT INTO conversation_source_tags VALUES ('c1', 'M1', 'gone'), ('c1', 'M2', 'file');
       INSERT INTO conversation_turns (id, conversation_id, seq, role, text, at, sources_json) VALUES
         ('t1', 'c1', 0, 'assistant', 'What it said.', '', '["M1","M2"]'),
         ('t2', 'c1', 1, 'assistant', 'In the file.', '', '["M2"]')`
    )
    old.close()
    const db = openDataDb(path)
    expect(db.prepare("SELECT id FROM conversation_turns").all()).toEqual([
      { id: "t2" },
    ])
    db.close()
  })

  test("an answer from before a text was edited goes with the upgrade, a later one stays", () => {
    const path = tempPath()
    const old = databaseBefore(path, CONVERSATION_REMOVED_TEXTS_SQL)
    old.exec(
      "INSERT INTO entities (id, kind, name, tag, created_at) VALUES ('e', 'personal', 'Me', 'ME', '')"
    )
    const versions = [sha("first"), sha("second")]
    for (const version of versions)
      old
        .prepare(
          `INSERT INTO documents (sha256, source, source_ref, mime, entity_id, ingested_at)
           VALUES (?, 'messages', 'm', 'application/x-eido-message', 'e', '')`
        )
        .run(version)
    old
      .prepare(
        "INSERT INTO document_heads VALUES ('messages', 'm', ?, '2030-01-02T00:00:00.000Z')"
      )
      .run(versions[1] ?? "")
    old.exec(
      `INSERT INTO conversations (id, created_at, last_activity_at) VALUES ('c1', '', ''), ('c2', '', '');
       INSERT INTO conversation_source_tags VALUES ('c1', 'M1', 'm'), ('c2', 'M1', 'other');
       INSERT INTO conversation_turns (id, conversation_id, seq, role, text, at, sources_json) VALUES
         ('t1', 'c1', 0, 'assistant', 'As it was.', '2030-01-01T00:00:00.000Z', '["M1"]'),
         ('t2', 'c1', 1, 'assistant', 'As it is.', '2030-01-03T00:00:00.000Z', '["M1"]'),
         ('t3', 'c2', 0, 'assistant', 'Something else.', '2030-01-01T00:00:00.000Z', '["M1"]');
       INSERT INTO conversation_digests VALUES
         ('c1', 'f1', 'p', 'As it was.', '2030-01-01T00:00:00.000Z', 's', 1),
         ('c2', 'f2', 'p', 'Something else.', '2030-01-01T00:00:00.000Z', 's', 1)`
    )
    old.close()
    const db = openDataDb(path)
    expect(
      db.prepare("SELECT id FROM conversation_turns ORDER BY id").all()
    ).toEqual([{ id: "t2" }, { id: "t3" }])
    expect(
      db.prepare("SELECT conversation_id FROM conversation_digests").all()
    ).toEqual([{ conversation_id: "c2" }])
    db.close()
  })

  test.each<[string, string, string[]]>([
    ["route", CONVERSATION_TURN_ROUTE_SQL, ["route"]],
    [
      "outside readers'",
      CONVERSATION_TURN_READERS_SQL,
      ["read_by_json", "also_asked_json"],
    ],
  ])(
    "a turn stored before the %s column loads after the upgrade, with nothing in it",
    (_name, migration, columns) => {
      const path = tempPath()
      const old = databaseBefore(path, migration)
      old.exec(
        `INSERT INTO conversations (id, created_at, last_activity_at)
           VALUES ('c1', '2030-01-01T00:00:00Z', '2030-01-01T00:00:00Z');
         INSERT INTO conversation_turns (id, conversation_id, seq, role, text, at, sources_json)
           VALUES ('t1', 'c1', 0, 'assistant', 'An old reply.', '2030-01-01T00:00:00Z', '[]')`
      )
      expect(() =>
        old.prepare(`SELECT ${columns.join(", ")} FROM conversation_turns`)
      ).toThrow(/no such column/)
      old.close()

      const db = openDataDb(path)
      expect(ledgerVersion(db)).toBe(LEDGER_SCHEMA_VERSION)
      expect(
        db
          .prepare(
            `SELECT id, text, ${columns.join(", ")} FROM conversation_turns`
          )
          .all()
      ).toEqual([
        {
          id: "t1",
          text: "An old reply.",
          ...Object.fromEntries(columns.map((column) => [column, null])),
        },
      ])
      db.close()
    }
  )

  test("the backfill trigger allows only entity_id NULL -> known entity", async () => {
    const path = tempPath()
    databaseAtIssue19Schema(path)
    const entityId = await createDefaultEntity(path)
    // The ledger schema without its backfill, so documents with no entity are still there.
    const db = openIndex(path)
    db.exec(LEDGER_MIGRATIONS[0] ?? "")
    const doc = sha("old-1")
    expect(() =>
      db
        .prepare(
          "UPDATE documents SET entity_id = ?, mime = 'text/plain' WHERE sha256 = ?"
        )
        .run(entityId, doc)
    ).toThrow(/documents are immutable/)
    expect(() =>
      db
        .prepare("UPDATE documents SET entity_id = ? WHERE sha256 = ?")
        .run("no-such-entity", doc)
    ).toThrow(/known entity/)
    db.prepare("UPDATE documents SET entity_id = ? WHERE sha256 = ?").run(
      entityId,
      doc
    )
    expect(() =>
      db
        .prepare("UPDATE documents SET entity_id = NULL WHERE sha256 = ?")
        .run(doc)
    ).toThrow(/documents are immutable/)
    db.close()
  })
})

describe("every document has exactly one entity", () => {
  test("inserting a document without an entity, or with an unknown one, fails", async () => {
    const { db, property } = await ledgerFixture()
    const ingest = (entityId?: string) =>
      ingestBatch(db, {
        connector: "gmail",
        stream: "inbox",
        documents: [testDoc("m1", entityId === undefined ? {} : { entityId })],
        nextCursor: "c1",
      })
    expect(() => ingest()).toThrow(/known entity/)
    expect(() => ingest("no-such-entity")).toThrow(/known entity/)
    expect(db.prepare("SELECT count(*) AS n FROM documents").get()?.["n"]).toBe(
      0
    )
    expect(ingest(property.id).inserted).toBe(1)
    // A repeat of the stored document is skipped, with or without an entity.
    expect(ingest()).toEqual({
      inserted: 0,
      skipped: 1,
      pagesStored: 0,
      bodiesFilled: 0,
      uidvalidityChanged: false,
    })
    expect(
      db.prepare("SELECT entity_id FROM documents").get()?.["entity_id"]
    ).toBe(property.id)
  })

  test("a stored document cannot be updated or deleted", async () => {
    const { db, property, company } = await ledgerFixture()
    const [doc] = addDocs(db, [testDoc("m1", { entityId: property.id })])
    expect(() =>
      db
        .prepare("UPDATE documents SET entity_id = ? WHERE sha256 = ?")
        .run(company.id, doc ?? "")
    ).toThrow(/documents are immutable/)
    expect(() =>
      db.prepare("DELETE FROM documents WHERE sha256 = ?").run(doc ?? "")
    ).toThrow(/documents are immutable/)
  })
})
