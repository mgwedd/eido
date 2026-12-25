import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { ingestBatch } from "./ingest"
import type { IndexedDocument } from "./ingest"
import { purgeSourceRef } from "./purge"
import { MIGRATIONS, openIndex } from "./schema"
import { search } from "./search"

const sha = (n: number): string => n.toString(16).padStart(64, "0")

function doc(
  n: number,
  source: string,
  sourceRef: string,
  body: string
): IndexedDocument {
  return {
    sha256: sha(n),
    source,
    sourceRef,
    mime: "text/plain",
    body,
    occurredAt: "2026-11-02T09:00:00Z",
    headers: { threadId: `${source}:chat-1` },
    names: [{ role: "from", name: "Avery Quill" }],
  }
}

let db: DatabaseSync
beforeEach(() => {
  db = openIndex(":memory:")
})

function store(docs: IndexedDocument[], headSha?: string): void {
  const first = docs[0]
  ingestBatch(db, {
    connector: "test",
    stream: "test",
    documents: docs,
    ...(first === undefined || headSha === undefined
      ? {}
      : {
          heads: [
            {
              source: first.source,
              sourceRef: first.sourceRef,
              sha256: headSha,
            },
          ],
        }),
    nextCursor: "c",
  })
}

function facts(n: number, guid: string): void {
  db.prepare(
    `INSERT INTO message_facts (sha256, guid, chat, service, sender, from_me, attachments_json)
     VALUES (?, ?, 'chat-1', 'iMessage', 'avery@example.invalid', 0, '[]')`
  ).run(sha(n), guid)
}

const count = (sql: string): unknown => db.prepare(sql).get()?.["n"]
const hits = (text: string): string[] =>
  search(db, { text }).map((hit) => hit.sha256)

describe("purgeSourceRef", () => {
  test("clears every version's text, search rows, names, facts and the head", () => {
    store(
      [
        doc(1, "messages", "g-1", "first about cobalt"),
        doc(2, "messages", "g-1", "second about cobalt"),
      ],
      sha(2)
    )
    facts(1, "g-1")
    facts(2, "g-1")
    expect(hits("cobalt").sort()).toEqual([sha(2)])

    expect(purgeSourceRef(db, "messages", "g-1")).toBe(2)

    expect(hits("cobalt")).toEqual([])
    expect(
      db
        .prepare(
          "SELECT body, title, occurred_at, thread_id FROM document_text ORDER BY sha256"
        )
        .all()
    ).toEqual([
      { body: "", title: null, occurred_at: null, thread_id: null },
      { body: "", title: null, occurred_at: null, thread_id: null },
    ])
    expect(
      count(
        "SELECT count(*) AS n FROM document_fts WHERE document_fts MATCH 'cobalt'"
      )
    ).toBe(0)
    expect(count("SELECT count(*) AS n FROM name_keys")).toBe(0)
    expect(count("SELECT count(*) AS n FROM message_facts")).toBe(0)
    expect(
      db
        .prepare("SELECT sha256 FROM document_heads WHERE source_ref = 'g-1'")
        .get()
    ).toEqual({ sha256: null })
    // The documents rows stay, so a removed version is known and is not stored again.
    expect(count("SELECT count(*) AS n FROM documents")).toBe(2)
  })

  test("keeps the named version and its head", () => {
    store(
      [
        doc(1, "messages", "g-1", "old about saffron"),
        doc(2, "messages", "g-1", "new about turmeric"),
      ],
      sha(2)
    )
    facts(1, "g-1")
    facts(2, "g-1")
    expect(purgeSourceRef(db, "messages", "g-1", { keep: sha(2) })).toBe(1)
    expect(hits("saffron")).toEqual([])
    expect(hits("turmeric")).toEqual([sha(2)])
    expect(db.prepare("SELECT sha256 FROM message_facts").all()).toEqual([
      { sha256: sha(2) },
    ])
    expect(
      db
        .prepare("SELECT sha256 FROM document_heads WHERE source_ref = 'g-1'")
        .get()
    ).toEqual({ sha256: sha(2) })
  })

  test("a second purge clears nothing more", () => {
    store([doc(1, "messages", "g-1", "once about thyme")], sha(1))
    expect(purgeSourceRef(db, "messages", "g-1")).toBe(1)
    expect(purgeSourceRef(db, "messages", "g-1")).toBe(0)
  })

  test("leaves other items and other sources alone", () => {
    store([doc(1, "messages", "g-1", "gone about basil")], sha(1))
    store([doc(2, "messages", "g-2", "kept about basil")], sha(2))
    store([doc(3, "files", "g-1", "file about basil")], sha(3))
    purgeSourceRef(db, "messages", "g-1")
    expect(hits("basil").sort()).toEqual([sha(2), sha(3)])
  })

  test("the schema refuses a clear of any other source's text", () => {
    store([doc(1, "files", "f-1", "immutable about cedar")], sha(1))
    expect(() =>
      db
        .prepare(
          `UPDATE document_text SET body = '', title = NULL, occurred_at = NULL, message_id = NULL,
           in_reply_to = NULL, references_json = NULL, thread_id = NULL, attachment_of = NULL
           WHERE sha256 = ?`
        )
        .run(sha(1))
    ).toThrow()
    expect(hits("cedar")).toEqual([sha(1)])
  })

  test("the schema refuses to refill a cleared message", () => {
    store([doc(1, "messages", "g-1", "purged about juniper")], sha(1))
    purgeSourceRef(db, "messages", "g-1")
    expect(() =>
      db
        .prepare(
          "UPDATE document_text SET body = 'purged about juniper' WHERE sha256 = ?"
        )
        .run(sha(1))
    ).toThrow()
    expect(hits("juniper")).toEqual([])
  })

  test("joins the caller's transaction, so a rollback restores the text", () => {
    store([doc(1, "messages", "g-1", "restored about sorrel")], sha(1))
    db.exec("BEGIN")
    purgeSourceRef(db, "messages", "g-1")
    db.exec("ROLLBACK")
    expect(hits("sorrel")).toEqual([sha(1)])
  })

  test("a failure part way undoes the whole purge", () => {
    store([doc(1, "messages", "g-1", "atomic about chervil")], sha(1))
    facts(1, "g-1")
    db.exec(
      "CREATE TEMP TRIGGER fail_facts BEFORE DELETE ON message_facts BEGIN SELECT RAISE(ABORT, 'boom'); END"
    )
    expect(() => purgeSourceRef(db, "messages", "g-1")).toThrow("boom")
    expect(hits("chervil")).toEqual([sha(1)])
    expect(db.isTransaction).toBe(false)
  })
})

describe("the file after a purge", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "eido-purge-"))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const path = (): string => join(dir, "eido-data.db")

  /** Every tenth message is removed: enough of them that pages are split, merged and freed. */
  const removed = (n: number): boolean => n % 10 === 7
  const messages = (from: number, to: number): IndexedDocument[] =>
    Array.from({ length: to - from }, (_, i) => {
      const n = from + i
      return removed(n)
        ? {
            ...doc(n, "messages", `g-${n}`, `Obsidian ${n} is under the mat`),
            names: [{ role: "from", name: "Wendeline" }],
          }
        : doc(n, "messages", `g-${n}`, `Lanterns ${n} are in the hall`)
    })
  const purge = (from: number, to: number): void => {
    for (let n = from; n < to; n++)
      if (removed(n)) purgeSourceRef(db, "messages", `g-${n}`)
  }
  /** The words a closed database still holds, in its file or in any beside it. */
  const left = (...words: string[]): string[] => {
    db.close()
    const bytes = readdirSync(dir)
      .map((name) => readFileSync(join(dir, name), "latin1").toLowerCase())
      .join("\n")
    return words.filter((word) => bytes.includes(word))
  }
  // Without the first letters, which the search index stores apart.
  const WORDS = ["bsidian", "under the mat", "endeline", "anterns"] as const

  test("holds nothing of the removed texts", () => {
    db = openIndex(path())
    store(messages(0, 400))
    store(messages(400, 600))
    purge(0, 600)
    expect(left(...WORDS)).toEqual(["anterns"])
  })

  test("holds nothing of them either when they were stored, or removed, by an older version", () => {
    db = new DatabaseSync(path())
    db.exec("PRAGMA secure_delete = OFF")
    for (const migration of MIGRATIONS.slice(0, 30)) db.exec(migration)
    db.exec("PRAGMA user_version = 30")
    store(messages(0, 600))
    purge(0, 300)
    expect(left(...WORDS)).toEqual([...WORDS])

    db = openIndex(path())
    const indexed = (match: string): unknown[] =>
      db
        .prepare(
          `SELECT t.sha256 FROM document_fts JOIN document_text t ON t.rowid = document_fts.rowid
           WHERE document_fts MATCH ?`
        )
        .all(match)
        .map((row) => row["sha256"])
    // The index still points at the right rows.
    expect(indexed("lanterns 599")).toEqual([sha(599)])
    expect(indexed("obsidian")).toHaveLength(30)
    purge(300, 600)
    expect(indexed("obsidian")).toEqual([])
    expect(left(...WORDS)).toEqual(["anterns"])
  })
})
