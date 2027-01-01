import type { DatabaseSync } from "node:sqlite"
import type { CoreApiError, CoreApiThingsTodos } from "@eido/schemas"
import { validateCoreApiThingsTodos } from "@eido/schemas"
import { beforeEach, describe, expect, test } from "vitest"
import { indexTodos } from "../context/context.test-support"
import { ingestBatch } from "../index/index"
import { openIndex } from "../index/schema"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { createApiHandler } from "./handler"
import type { ApiHandler } from "./handler"

let db: DatabaseSync
let handle: ApiHandler

beforeEach(async () => {
  db = openIndex(":memory:")
  handle = createApiHandler({
    profile: (await ledgerFixture()).profile,
    allowedHosts: ["core.test"],
    basePath: "/api/core",
    documents: { db },
  })
  indexTodos(db, [
    { id: "todo-water", title: "Water the ferns" },
    { id: "todo-bins", title: "Take the bins out", status: "completed" },
    { id: "todo-blank", title: "", status: "canceled" },
    { id: "todo-long", title: "x".repeat(600) },
  ])
})

const get = (query: string, method = "GET"): Promise<Response> =>
  handle(
    new Request(`http://core.test/api/core/things/todos${query}`, { method })
  )

describe("GET /things/todos", () => {
  test("names the asked to-dos in the order asked and leaves an unknown id out", async () => {
    const response = await get("?ids=todo-bins,todo-gone,todo-water,todo-bins")
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    expect(validateCoreApiThingsTodos(body).ok).toBe(true)
    expect(body).toEqual({
      todos: [
        { id: "todo-bins", title: "Take the bins out", status: "completed" },
        { id: "todo-water", title: "Water the ferns", status: "open" },
      ],
    } satisfies CoreApiThingsTodos)
  })

  test("answers from the current version once a to-do is renamed and finished", async () => {
    indexTodos(db, [
      { id: "todo-water", title: "Water all ferns", status: "completed" },
    ])
    expect(await (await get("?ids=todo-water")).json()).toEqual({
      todos: [
        { id: "todo-water", title: "Water all ferns", status: "completed" },
      ],
    })
  })

  test("says a to-do the sync let go of is gone, by the last name it had", async () => {
    indexTodos(db, [
      { id: "todo-water", title: "Water all ferns", status: "completed" },
    ])
    ingestBatch(db, {
      connector: "things",
      stream: "todos",
      documents: [],
      heads: [
        {
          source: "things",
          sourceRef: "things:///show?id=todo-water",
          sha256: null,
        },
      ],
      nextCursor: "c2",
    })
    expect(await (await get("?ids=todo-water")).json()).toEqual({
      todos: [{ id: "todo-water", title: "Water all ferns", status: "gone" }],
    })
  })

  test("keeps an empty title empty and cuts a long one to the schema's limit", async () => {
    const body = (await (
      await get("?ids=todo-blank,todo-long")
    ).json()) as CoreApiThingsTodos
    expect(validateCoreApiThingsTodos(body).ok).toBe(true)
    expect(body.todos).toEqual([
      { id: "todo-blank", title: "", status: "canceled" },
      { id: "todo-long", title: "x".repeat(500), status: "open" },
    ])
  })

  test.each([
    ["no ids", ""],
    ["only separators", "?ids=,,"],
    ["an id over the intents' own limit", `?ids=${"a".repeat(129)}`],
    [
      "more ids than one answer holds",
      `?ids=${Array.from({ length: 101 }, (_, i) => `t${String(i)}`).join(",")}`,
    ],
  ])("refuses %s", async (_name, query) => {
    const response = await get(query)
    expect(response.status).toBe(400)
    const body = (await response.json()) as CoreApiError
    expect(body.error.code).toBe("bad_request")
  })

  test("a write method is 405 with Allow: GET", async () => {
    const response = await get("?ids=todo-water", "PUT")
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("GET")
  })

  test("asks who is calling first, so a refused caller reads nothing", async () => {
    const guarded = createApiHandler({
      profile: (await ledgerFixture()).profile,
      allowedHosts: ["core.test"],
      basePath: "/api/core",
      documents: { db },
      admit: (_request, path) =>
        Promise.resolve(
          path === "/things/todos"
            ? new Response(null, { status: 403 })
            : { role: "owner", ended: () => Promise.resolve(null) }
        ),
    })
    const response = await guarded(
      new Request("http://core.test/api/core/things/todos?ids=todo-water")
    )
    expect(response.status).toBe(403)
    expect(await response.text()).toBe("")
  })
})
