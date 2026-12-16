import type { DatabaseSync } from "node:sqlite"
import { beforeEach, describe, expect, test } from "vitest"
import {
  addDocs,
  ledgerFixture,
  sha,
  testDoc,
} from "../ledger/ledger.test-support"
import {
  addMembers,
  createCollection,
  getCollection,
  listCollections,
  listConversations,
  removeMembers,
  updateCollection,
} from "./collections"
import type { IndexedDocument } from "../index/ingest"
import type { CollectionDeps } from "./collections"

let db: DatabaseSync
let entityId: string
let clockIso: string
let deps: CollectionDeps

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  clockIso = "2026-03-01T10:00:00.000Z"
  deps = { db, now: () => new Date(clockIso) }
})

const doc = (
  id: string,
  over: Partial<IndexedDocument> = {}
): IndexedDocument => testDoc(id, { entityId, ...over })

async function made(name: string): Promise<string> {
  const result = await createCollection(deps, name)
  if (!result.ok) throw new Error(result.reason)
  return result.collection.id
}

const memberRow = (id: string, hash: string) =>
  db
    .prepare(
      "SELECT added_at, removed_at FROM collection_members WHERE collection_id = ? AND sha256 = ?"
    )
    .get(id, hash)

describe("createCollection", () => {
  test("trims the name and stamps the clock", async () => {
    const result = await createCollection(deps, "  Taxes 2026  ")
    expect(result).toMatchObject({
      ok: true,
      collection: {
        name: "Taxes 2026",
        documentCount: 0,
        createdAt: "2026-03-01T10:00:00.000Z",
      },
    })
  })

  test("refuses a name already taken, ignoring case and padding", async () => {
    await made("Taxes")
    expect(await createCollection(deps, " tAXES ")).toEqual({
      ok: false,
      reason: "duplicate_name",
    })
    expect(listCollections(db)).toHaveLength(1)
  })
})

describe("updateCollection", () => {
  test("renames, and refuses a name another collection holds", async () => {
    const taxes = await made("Taxes")
    await made("Lease")
    const renamed = await updateCollection(deps, taxes, { name: "Returns" })
    expect(renamed).toMatchObject({ ok: true, collection: { name: "Returns" } })
    expect(await updateCollection(deps, taxes, { name: "LEASE" })).toEqual({
      ok: false,
      reason: "duplicate_name",
    })
    expect(getCollection(db, taxes)?.name).toBe("Returns")
  })

  test("renaming to its own name in another case is allowed", async () => {
    const taxes = await made("Taxes")
    const result = await updateCollection(deps, taxes, { name: "TAXES" })
    expect(result).toMatchObject({ ok: true, collection: { name: "TAXES" } })
  })

  test("archiving hides it from the list, keeps it by id and keeps the first archive time", async () => {
    const taxes = await made("Taxes")
    await made("Lease")
    await updateCollection(deps, taxes, { archived: true })
    clockIso = "2026-03-02T10:00:00.000Z"
    await updateCollection(deps, taxes, { archived: true })
    expect(listCollections(db).map((c) => c.name)).toEqual(["Lease"])
    expect(getCollection(db, taxes)?.name).toBe("Taxes")
    expect(
      db.prepare("SELECT archived_at FROM collections WHERE id = ?").get(taxes)
    ).toEqual({ archived_at: "2026-03-01T10:00:00.000Z" })
  })

  test("restoring brings it back to the list", async () => {
    const taxes = await made("Taxes")
    await updateCollection(deps, taxes, { archived: true })
    await updateCollection(deps, taxes, { archived: false })
    expect(listCollections(db).map((c) => c.name)).toEqual(["Taxes"])
  })

  test("reports an unknown id", async () => {
    expect(await updateCollection(deps, "nope", { archived: true })).toEqual({
      ok: false,
      reason: "not_found",
    })
  })
})

describe("members", () => {
  test("adding counts each document once, however often it is named", async () => {
    const id = await made("Taxes")
    const [a, b] = addDocs(db, [doc("a"), doc("b")])
    const result = await addMembers(deps, id, [a!, b!, a!])
    expect(result).toMatchObject({ ok: true, collection: { documentCount: 2 } })
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM collection_members WHERE collection_id = ?"
        )
        .get(id)
    ).toEqual({ n: 2 })
  })

  test("adding again changes nothing, including added_at", async () => {
    const id = await made("Taxes")
    const [a] = addDocs(db, [doc("a")])
    await addMembers(deps, id, [a!])
    const before = memberRow(id, a!)
    clockIso = "2026-04-01T00:00:00.000Z"
    await addMembers(deps, id, [a!])
    expect(memberRow(id, a!)).toEqual(before)
  })

  test("removal sets removed_at, drops the count and keeps the document", async () => {
    const id = await made("Taxes")
    const [a, b] = addDocs(db, [doc("a"), doc("b")])
    await addMembers(deps, id, [a!, b!])
    clockIso = "2026-03-05T00:00:00.000Z"
    const result = await removeMembers(deps, id, [a!])
    expect(result).toMatchObject({ ok: true, collection: { documentCount: 1 } })
    expect(memberRow(id, a!)).toMatchObject({
      removed_at: "2026-03-05T00:00:00.000Z",
    })
    expect(
      db.prepare("SELECT 1 FROM documents WHERE sha256 = ?").get(a!)
    ).toBeDefined()
  })

  test("removing again keeps the first removal time, and removing a non-member is a no-op", async () => {
    const id = await made("Taxes")
    const [a, b] = addDocs(db, [doc("a"), doc("b")])
    await addMembers(deps, id, [a!])
    clockIso = "2026-03-05T00:00:00.000Z"
    await removeMembers(deps, id, [a!])
    clockIso = "2026-03-09T00:00:00.000Z"
    await removeMembers(deps, id, [a!, b!])
    expect(memberRow(id, a!)).toMatchObject({
      removed_at: "2026-03-05T00:00:00.000Z",
    })
    expect(memberRow(id, b!)).toBeUndefined()
  })

  test("re-adding a removed document clears removed_at and keeps its first added_at", async () => {
    const id = await made("Taxes")
    const [a] = addDocs(db, [doc("a")])
    await addMembers(deps, id, [a!])
    clockIso = "2026-03-05T00:00:00.000Z"
    await removeMembers(deps, id, [a!])
    clockIso = "2026-03-07T00:00:00.000Z"
    const result = await addMembers(deps, id, [a!])
    expect(result).toMatchObject({ ok: true, collection: { documentCount: 1 } })
    expect(memberRow(id, a!)).toEqual({
      added_at: "2026-03-01T10:00:00.000Z",
      removed_at: null,
    })
  })

  test("a hash with no document refuses the whole add and names its position", async () => {
    const id = await made("Taxes")
    const [a] = addDocs(db, [doc("a")])
    const result = await addMembers(deps, id, [a!, sha("ghost"), sha("ghost2")])
    expect(result).toEqual({
      ok: false,
      reason: "unknown_documents",
      indexes: [1, 2],
    })
    expect(memberRow(id, a!)).toBeUndefined()
  })

  test("an unknown collection is not_found for both directions", async () => {
    expect(await addMembers(deps, "nope", [])).toEqual({
      ok: false,
      reason: "not_found",
    })
    expect(await removeMembers(deps, "nope", [])).toEqual({
      ok: false,
      reason: "not_found",
    })
  })

  test("archiving keeps the members", async () => {
    const id = await made("Taxes")
    const [a] = addDocs(db, [doc("a")])
    await addMembers(deps, id, [a!])
    await updateCollection(deps, id, { archived: true })
    expect(getCollection(db, id)?.documentCount).toBe(1)
  })

  test("the count leaves out a file document that is not the current version", async () => {
    const id = await made("Taxes")
    const [file, mail] = addDocs(db, [
      doc("file", { source: "files", sourceRef: "/notes.txt" }),
      doc("mail"),
    ])
    await addMembers(deps, id, [file!, mail!])
    expect(getCollection(db, id)?.documentCount).toBe(1)
    db.prepare(
      "INSERT INTO document_heads (source, source_ref, sha256, updated_at) VALUES ('files', '/notes.txt', ?, ?)"
    ).run(file!, clockIso)
    expect(getCollection(db, id)?.documentCount).toBe(2)
  })
})

describe("listCollections", () => {
  test("lists oldest first", async () => {
    await made("B")
    clockIso = "2026-03-02T00:00:00.000Z"
    await made("A")
    expect(listCollections(db).map((c) => c.name)).toEqual(["B", "A"])
  })
})

describe("listConversations", () => {
  const insert = (id: string, last: string): void => {
    db.prepare(
      "INSERT INTO conversations (id, created_at, last_activity_at) VALUES (?, ?, ?)"
    ).run(id, "2026-02-01T00:00:00.000Z", last)
  }

  test("lists the most recently active first; an unbound thread has no collection or title", () => {
    insert("c1", "2026-02-01T00:00:00.000Z")
    insert("c2", "2026-02-03T00:00:00.000Z")
    insert("c3", "2026-02-02T00:00:00.000Z")
    expect(listConversations(db, 50, 0)).toEqual({
      conversations: ["c2", "c3", "c1"].map((id) => ({
        id,
        createdAt: "2026-02-01T00:00:00.000Z",
        lastActivityAt: {
          c1: "2026-02-01T00:00:00.000Z",
          c2: "2026-02-03T00:00:00.000Z",
          c3: "2026-02-02T00:00:00.000Z",
        }[id],
        collectionId: null,
        title: null,
        archived: false,
        documentCount: null,
      })),
      nextOffset: null,
    })
  })

  test("lists a bound thread with its collection and title", async () => {
    const collectionId = await made("Lease")
    db.prepare(
      "INSERT INTO conversations (id, created_at, last_activity_at, collection_id, title) VALUES (?, ?, ?, ?, ?)"
    ).run(
      "c1",
      "2026-02-01T00:00:00.000Z",
      "2026-02-04T00:00:00.000Z",
      collectionId,
      "Lease questions"
    )
    expect(listConversations(db, 50, 0).conversations).toEqual([
      {
        id: "c1",
        createdAt: "2026-02-01T00:00:00.000Z",
        lastActivityAt: "2026-02-04T00:00:00.000Z",
        collectionId,
        title: "Lease questions",
        archived: false,
        documentCount: 0,
      },
    ])
  })

  test("a bound thread counts its collection's live members, and marks it archived once it is", async () => {
    const collectionId = await made("Lease")
    const [a, b] = addDocs(db, [doc("a"), doc("b")])
    await addMembers(deps, collectionId, [a!, b!])
    await removeMembers(deps, collectionId, [b!])
    db.prepare(
      "INSERT INTO conversations (id, created_at, last_activity_at, collection_id) VALUES (?, ?, ?, ?)"
    ).run(
      "c1",
      "2026-02-01T00:00:00.000Z",
      "2026-02-04T00:00:00.000Z",
      collectionId
    )
    insert("c2", "2026-02-02T00:00:00.000Z")
    expect(
      listConversations(db, 50, 0).conversations.map(
        ({ id, archived, documentCount }) => ({ id, archived, documentCount })
      )
    ).toEqual([
      { id: "c1", archived: false, documentCount: 1 },
      { id: "c2", archived: false, documentCount: null },
    ])
    await updateCollection(deps, collectionId, { archived: true })
    expect(
      listConversations(db, 50, 0).conversations.map(
        ({ id, archived, documentCount }) => ({ id, archived, documentCount })
      )
    ).toEqual([
      { id: "c1", archived: true, documentCount: 1 },
      { id: "c2", archived: false, documentCount: null },
    ])
  })

  test("a thread's collection cannot be changed after creation", async () => {
    const first = await made("Lease")
    const second = await made("Taxes")
    db.prepare(
      "INSERT INTO conversations (id, created_at, last_activity_at, collection_id) VALUES (?, ?, ?, ?)"
    ).run("c1", "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", first)
    insert("c2", "2026-02-01T00:00:00.000Z")
    const rebind = db.prepare(
      "UPDATE conversations SET collection_id = ? WHERE id = ?"
    )
    expect(() => rebind.run(second, "c1")).toThrow(
      "a conversation keeps the collection it was created with"
    )
    expect(() => rebind.run(null, "c1")).toThrow(
      "a conversation keeps the collection it was created with"
    )
    expect(() => rebind.run(first, "c2")).toThrow(
      "a conversation keeps the collection it was created with"
    )
    db.prepare(
      "UPDATE conversations SET last_activity_at = ? WHERE id = ?"
    ).run("2026-02-05T00:00:00.000Z", "c1")
    expect(listConversations(db, 50, 0).conversations[0]).toMatchObject({
      id: "c1",
      collectionId: first,
      lastActivityAt: "2026-02-05T00:00:00.000Z",
    })
  })

  test("a thread cannot be bound to a collection that does not exist", () => {
    expect(() =>
      db
        .prepare(
          "INSERT INTO conversations (id, created_at, last_activity_at, collection_id) VALUES (?, ?, ?, ?)"
        )
        .run(
          "c1",
          "2026-02-01T00:00:00.000Z",
          "2026-02-01T00:00:00.000Z",
          "missing"
        )
    ).toThrow("FOREIGN KEY constraint failed")
  })

  test("pages with nextOffset until the last page", () => {
    insert("c1", "2026-02-01T00:00:00.000Z")
    insert("c2", "2026-02-02T00:00:00.000Z")
    insert("c3", "2026-02-03T00:00:00.000Z")
    const first = listConversations(db, 2, 0)
    expect(first.conversations.map((c) => c.id)).toEqual(["c3", "c2"])
    expect(first.nextOffset).toBe(2)
    const second = listConversations(db, 2, 2)
    expect(second.conversations.map((c) => c.id)).toEqual(["c1"])
    expect(second.nextOffset).toBeNull()
  })

  test("a page that ends exactly at the last thread has no next page", () => {
    insert("c1", "2026-02-01T00:00:00.000Z")
    insert("c2", "2026-02-02T00:00:00.000Z")
    expect(listConversations(db, 2, 0).nextOffset).toBeNull()
  })
})
