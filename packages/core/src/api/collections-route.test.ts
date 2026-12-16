import type { DatabaseSync } from "node:sqlite"
import type { CoreApiError } from "@eido/schemas"
import {
  validateCoreApiCollection,
  validateCoreApiCollectionList,
  validateCoreApiConversationList,
} from "@eido/schemas"
import { beforeEach, describe, expect, test } from "vitest"
import {
  createConversationStore,
  openConversationIndex,
} from "../conversation/index"
import {
  addDocs,
  ledgerFixture,
  sha,
  testDoc,
} from "../ledger/ledger.test-support"
import { createApiHandler } from "./handler"
import type { ApiHandler } from "./handler"

let db: DatabaseSync
let hashes: string[]
let handle: ApiHandler

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  hashes = addDocs(
    db,
    ["a", "b", "c"].map((id) => testDoc(id, { entityId: fixture.property.id }))
  )
  handle = createApiHandler({
    profile: fixture.profile,
    allowedHosts: ["core.test"],
    basePath: "/api/core",
    collections: { db },
    conversations: createConversationStore({
      db,
      index: openConversationIndex(":memory:"),
    }),
  })
})

function send(
  method: string,
  path: string,
  body?: unknown,
  via: ApiHandler = handle
): Promise<Response> {
  return via(
    new Request(`http://core.test/api/core${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  )
}

async function errorOf(
  response: Response
): Promise<CoreApiError["error"] & { status: number }> {
  const body = (await response.json()) as CoreApiError
  return { status: response.status, ...body.error }
}

async function collectionOf(response: Response) {
  const checked = validateCoreApiCollection(await response.json())
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

async function names(): Promise<string[]> {
  const response = await send("GET", "/collections")
  expect(response.status).toBe(200)
  const checked = validateCoreApiCollectionList(await response.json())
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value.collections.map((c) => c.name)
}

async function countIn(id: string): Promise<number> {
  const checked = validateCoreApiCollectionList(
    await (await send("GET", "/collections")).json()
  )
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  const found = checked.value.collections.find((c) => c.id === id)
  if (found === undefined) throw new Error("collection not listed")
  return found.documentCount
}

async function create(name: string) {
  const response = await send("POST", "/collections", { name })
  expect(response.status).toBe(201)
  return collectionOf(response)
}

describe("POST /collections", () => {
  test("creates an empty collection with 201", async () => {
    const response = await send("POST", "/collections", { name: "Taxes" })
    expect(response.status).toBe(201)
    expect(await collectionOf(response)).toMatchObject({
      name: "Taxes",
      documentCount: 0,
    })
  })

  test("answers 409 duplicate_name for the same name in another case", async () => {
    await create("Taxes")
    expect(
      await errorOf(await send("POST", "/collections", { name: "taxes" }))
    ).toMatchObject({
      status: 409,
      code: "duplicate_name",
    })
  })

  test.each([
    ["a blank name", { name: "   " }],
    ["no name", {}],
    ["an unknown field", { name: "Taxes", color: "red" }],
  ])("answers 422 for %s", async (_label, body) => {
    expect((await send("POST", "/collections", body)).status).toBe(422)
  })

  test("answers 415 to a body that is not JSON", async () => {
    const response = await handle(
      new Request("http://core.test/api/core/collections", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: '{"name":"Taxes"}',
      })
    )
    expect(response.status).toBe(415)
  })

  test("answers 405 to DELETE", async () => {
    const response = await send("DELETE", "/collections")
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("GET, POST")
  })
})

describe("GET /collections", () => {
  test("lists the collections with their live document counts", async () => {
    const taxes = await create("Taxes")
    await create("Lease")
    await send("PUT", `/collections/${taxes.id}/members`, {
      sha256s: [hashes[0], hashes[1]],
    })
    const response = await send("GET", "/collections")
    const checked = validateCoreApiCollectionList(await response.json())
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    expect(
      checked.value.collections.map((c) => [c.name, c.documentCount])
    ).toEqual([
      ["Taxes", 2],
      ["Lease", 0],
    ])
  })
})

describe("PATCH /collections/:id", () => {
  test("renames", async () => {
    const taxes = await create("Taxes")
    const response = await send("PATCH", `/collections/${taxes.id}`, {
      name: "Returns",
    })
    expect(response.status).toBe(200)
    expect(await collectionOf(response)).toMatchObject({
      id: taxes.id,
      name: "Returns",
    })
    expect(await names()).toEqual(["Returns"])
  })

  test("answers 409 when the new name is taken", async () => {
    const taxes = await create("Taxes")
    await create("Lease")
    const response = await send("PATCH", `/collections/${taxes.id}`, {
      name: "lease",
    })
    expect((await errorOf(response)).code).toBe("duplicate_name")
  })

  test("archiving hides it from the list, and restoring brings it back", async () => {
    const taxes = await create("Taxes")
    expect(
      (await send("PATCH", `/collections/${taxes.id}`, { archived: true }))
        .status
    ).toBe(200)
    expect(await names()).toEqual([])
    await send("PATCH", `/collections/${taxes.id}`, { archived: false })
    expect(await names()).toEqual(["Taxes"])
  })

  test("a thread stays readable after its collection is archived", async () => {
    const taxes = await create("Taxes")
    db.prepare(
      "INSERT INTO conversations (id, created_at, last_activity_at) VALUES ('t1', '2026-02-01T00:00:00.000Z', '2026-02-02T00:00:00.000Z')"
    ).run()
    await send("PATCH", `/collections/${taxes.id}`, { archived: true })
    const response = await send("GET", "/conversations")
    const checked = validateCoreApiConversationList(await response.json())
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    expect(checked.value.conversations.map((c) => c.id)).toEqual(["t1"])
  })

  test("answers 422 to a body with neither field", async () => {
    const taxes = await create("Taxes")
    const response = await send("PATCH", `/collections/${taxes.id}`, {})
    expect(await errorOf(response)).toMatchObject({
      status: 422,
      code: "invalid",
      fields: [{ field: "name", message: "name or archived is required" }],
    })
  })

  test.each([
    ["a blank name", { name: "" }],
    ["a non-boolean archived", { archived: "yes" }],
    ["an unknown field", { name: "Taxes", extra: 1 }],
  ])("answers 422 for %s", async (_label, body) => {
    const taxes = await create("Taxes")
    expect((await send("PATCH", `/collections/${taxes.id}`, body)).status).toBe(
      422
    )
  })

  test("answers 404 for an unknown id", async () => {
    expect(
      (
        await errorOf(
          await send("PATCH", "/collections/missing", { archived: true })
        )
      ).status
    ).toBe(404)
  })

  test("answers 405 to PUT, listing PATCH", async () => {
    const response = await send("PUT", "/collections/x", { name: "Taxes" })
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("PATCH")
  })
})

describe("PUT and DELETE /collections/:id/members", () => {
  const members = (id: string): string => `/collections/${id}/members`

  test("adds documents and answers the collection with its new count", async () => {
    const taxes = await create("Taxes")
    const response = await send("PUT", members(taxes.id), {
      sha256s: [hashes[0], hashes[1]],
    })
    expect(response.status).toBe(200)
    expect(await collectionOf(response)).toMatchObject({
      id: taxes.id,
      documentCount: 2,
    })
  })

  test("adding is idempotent", async () => {
    const taxes = await create("Taxes")
    await send("PUT", members(taxes.id), { sha256s: [hashes[0]] })
    const again = await send("PUT", members(taxes.id), {
      sha256s: [hashes[0], hashes[0]],
    })
    expect((await collectionOf(again)).documentCount).toBe(1)
  })

  test("removing is idempotent and leaves the document indexed", async () => {
    const taxes = await create("Taxes")
    await send("PUT", members(taxes.id), { sha256s: [hashes[0], hashes[1]] })
    const first = await send("DELETE", members(taxes.id), {
      sha256s: [hashes[0]],
    })
    expect((await collectionOf(first)).documentCount).toBe(1)
    const again = await send("DELETE", members(taxes.id), {
      sha256s: [hashes[0], hashes[2]],
    })
    expect(again.status).toBe(200)
    expect((await collectionOf(again)).documentCount).toBe(1)
    expect(
      db
        .prepare("SELECT 1 FROM documents WHERE sha256 = ?")
        .get(hashes[0] ?? "")
    ).toBeDefined()
  })

  test("adding a removed document again counts it again", async () => {
    const taxes = await create("Taxes")
    await send("PUT", members(taxes.id), { sha256s: [hashes[0]] })
    await send("DELETE", members(taxes.id), { sha256s: [hashes[0]] })
    const back = await send("PUT", members(taxes.id), { sha256s: [hashes[0]] })
    expect((await collectionOf(back)).documentCount).toBe(1)
  })

  test("accepts 200 hashes and refuses 201", async () => {
    const taxes = await create("Taxes")
    const docs = Array.from({ length: 201 }, (_, i) => sha(`bulk-${String(i)}`))
    const entity = (
      db.prepare("SELECT entity_id FROM documents LIMIT 1").get() as {
        entity_id: string
      }
    ).entity_id
    addDocs(
      db,
      docs.map((hash, i) =>
        testDoc(`bulk-${String(i)}`, { sha256: hash, entityId: entity })
      )
    )
    const ok = await send("PUT", members(taxes.id), {
      sha256s: docs.slice(0, 200),
    })
    expect(ok.status).toBe(200)
    expect((await collectionOf(ok)).documentCount).toBe(200)
    const tooMany = await send("DELETE", members(taxes.id), { sha256s: docs })
    expect(tooMany.status).toBe(422)
    expect(await countIn(taxes.id)).toBe(200)
  })

  test("answers 422 naming the hash positions with no indexed document, and adds none", async () => {
    const taxes = await create("Taxes")
    const response = await send("PUT", members(taxes.id), {
      sha256s: [hashes[0], sha("ghost")],
    })
    expect(await errorOf(response)).toMatchObject({
      status: 422,
      fields: [{ field: "sha256s[1]", message: "no such document" }],
    })
    expect(await countIn(taxes.id)).toBe(0)
  })

  test("answers 422 for a malformed hash", async () => {
    const taxes = await create("Taxes")
    expect(
      (await send("PUT", members(taxes.id), { sha256s: ["not-a-hash"] })).status
    ).toBe(422)
  })

  test("answers 404 for an unknown collection", async () => {
    expect(
      (await send("PUT", members("missing"), { sha256s: [hashes[0]] })).status
    ).toBe(404)
    expect(
      (await send("DELETE", members("missing"), { sha256s: [hashes[0]] }))
        .status
    ).toBe(404)
  })

  test("answers 405 to POST, listing PUT and DELETE", async () => {
    const taxes = await create("Taxes")
    const response = await send("POST", members(taxes.id), { sha256s: [] })
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("PUT, DELETE")
  })
})

describe("GET /conversations", () => {
  const insert = (id: string, last: string): void => {
    db.prepare(
      "INSERT INTO conversations (id, created_at, last_activity_at) VALUES (?, '2026-02-01T00:00:00.000Z', ?)"
    ).run(id, last)
  }

  async function page(query = "") {
    const response = await send("GET", `/conversations${query}`)
    expect(response.status).toBe(200)
    const checked = validateCoreApiConversationList(await response.json())
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    return checked.value
  }

  test("is empty with no threads", async () => {
    expect(await page()).toEqual({ conversations: [], nextOffset: null })
  })

  test("lists the most recent first with null collection and title", async () => {
    insert("old", "2026-02-02T00:00:00.000Z")
    insert("new", "2026-02-05T00:00:00.000Z")
    const list = await page()
    expect(list.conversations).toEqual([
      {
        id: "new",
        createdAt: "2026-02-01T00:00:00.000Z",
        lastActivityAt: "2026-02-05T00:00:00.000Z",
        collectionId: null,
        title: null,
        archived: false,
        documentCount: null,
      },
      {
        id: "old",
        createdAt: "2026-02-01T00:00:00.000Z",
        lastActivityAt: "2026-02-02T00:00:00.000Z",
        collectionId: null,
        title: null,
        archived: false,
        documentCount: null,
      },
    ])
  })

  test("pages by limit and offset", async () => {
    insert("c1", "2026-02-01T00:00:00.000Z")
    insert("c2", "2026-02-02T00:00:00.000Z")
    insert("c3", "2026-02-03T00:00:00.000Z")
    const first = await page("?limit=2")
    expect(first.conversations.map((c) => c.id)).toEqual(["c3", "c2"])
    expect(first.nextOffset).toBe(2)
    const last = await page("?limit=2&offset=2")
    expect(last.conversations.map((c) => c.id)).toEqual(["c1"])
    expect(last.nextOffset).toBeNull()
  })

  test.each(["limit=0", "limit=101", "limit=abc", "offset=-1", "offset=1.5"])(
    "answers 422 for %s, naming the field",
    async (query) => {
      const error = await errorOf(await send("GET", `/conversations?${query}`))
      expect(error.status).toBe(422)
      expect(error.fields?.[0]?.field).toBe(query.split("=")[0])
    }
  )

  test("answers 405 to PATCH, listing GET and POST", async () => {
    const response = await send("PATCH", "/conversations", {})
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("GET, POST")
  })
})

describe("POST /conversations", () => {
  test("starts a thread bound to a collection, with its title trimmed, and lists it", async () => {
    const taxes = await create("Taxes")
    const response = await send("POST", "/conversations", {
      collectionId: taxes.id,
      title: "  2030 return  ",
    })
    expect(response.status).toBe(201)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      collectionId: taxes.id,
      title: "2030 return",
      archived: false,
      documentCount: 0,
    })
    const listed = validateCoreApiConversationList(
      await (await send("GET", "/conversations")).json()
    )
    if (!listed.ok) throw new Error(listed.errors.join("; "))
    expect(listed.value.conversations).toEqual([
      expect.objectContaining({
        id: body.id,
        collectionId: taxes.id,
        title: "2030 return",
      }),
    ])
  })

  test("starts an unbound, untitled thread from an empty body", async () => {
    const response = await send("POST", "/conversations", {})
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({
      collectionId: null,
      title: null,
      archived: false,
      documentCount: null,
    })
  })

  test("answers 404 for an unknown collection", async () => {
    const error = await errorOf(
      await send("POST", "/conversations", { collectionId: "missing" })
    )
    expect(error).toMatchObject({
      status: 404,
      code: "not_found",
      message: "no such collection",
    })
  })

  test("answers 404 for an archived collection", async () => {
    const taxes = await create("Taxes")
    await send("PATCH", `/collections/${taxes.id}`, { archived: true })
    const error = await errorOf(
      await send("POST", "/conversations", { collectionId: taxes.id })
    )
    expect(error.status).toBe(404)
  })

  test.each([
    ["an unknown field", { scope: "all" }],
    ["a blank title", { title: "   " }],
    ["a non-string collection", { collectionId: 7 }],
  ])("answers 422 for %s", async (_label, body) => {
    const error = await errorOf(await send("POST", "/conversations", body))
    expect(error).toMatchObject({ status: 422, code: "invalid" })
  })

  test("is not served without the conversation store", async () => {
    const bare = createApiHandler({
      profile: (await ledgerFixture()).profile,
      allowedHosts: ["core.test"],
      basePath: "/api/core",
      collections: { db },
    })
    expect((await send("GET", "/conversations", undefined, bare)).status).toBe(
      404
    )
  })
})

describe("without the collections dependency", () => {
  test("none of the routes is served", async () => {
    const bare = createApiHandler({
      profile: (await ledgerFixture()).profile,
      allowedHosts: ["core.test"],
      basePath: "/api/core",
    })
    expect((await send("GET", "/collections", undefined, bare)).status).toBe(
      404
    )
    expect(
      (await send("PUT", "/collections/x/members", { sha256s: [] }, bare))
        .status
    ).toBe(404)
  })
})
