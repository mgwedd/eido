import type { DatabaseSync } from "node:sqlite"
import {
  validateCoreApiError,
  validateCoreApiMemory,
  validateCoreApiMemoryList,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { openDataDb } from "../ledger/db"
import { createMemoryStore } from "../memory/store"
import type { MemoryStore } from "../memory/types"
import { createProfileStore } from "../profile/store"
import { createApiHandler } from "./handler"
import type { ApiHandler } from "./handler"

const NOW = new Date("2030-01-01T10:00:00.000Z")

let db: DatabaseSync
let memories: MemoryStore
let handle: ApiHandler

beforeEach(() => {
  db = openDataDb(":memory:")
  memories = createMemoryStore({ db, now: () => NOW })
  handle = createApiHandler({
    profile: createProfileStore(db, { audit: () => Promise.resolve() }),
    allowedHosts: ["core.test"],
    memories,
  })
})
afterEach(() => db.close())

const call = (method: string, path: string, body?: unknown) =>
  handle(
    new Request(`http://core.test${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
          }),
    })
  )

async function memoryOf(response: Response) {
  const checked = validateCoreApiMemory(await response.json())
  if (!checked.ok) throw new Error(checked.errors.join())
  return checked.value
}

describe("/memories", () => {
  test("adds, lists, changes and deletes one", async () => {
    const created = await call("POST", "/memories", {
      text: " I like short emails ",
    })
    expect(created.status).toBe(201)
    const memory = await memoryOf(created)
    expect(memory).toEqual({
      id: memory.id,
      text: "I like short emails",
      origin: "list",
      savedAt: NOW.toISOString(),
      suggestsRule: false,
    })

    const listed: unknown = await (await call("GET", "/memories")).json()
    expect(validateCoreApiMemoryList(listed).ok).toBe(true)
    expect(listed).toEqual({ memories: [memory], most: 100 })

    const changed = await call("PATCH", `/memories/${memory.id}`, {
      text: "Ask me before you send emails",
      was: "I like short emails",
    })
    expect(changed.status).toBe(200)
    expect(await memoryOf(changed)).toEqual({
      ...memory,
      text: "Ask me before you send emails",
      changedAt: NOW.toISOString(),
      suggestsRule: true,
    })

    const deleted = await call("DELETE", `/memories/${memory.id}`, {
      was: "Ask me before you send emails",
    })
    expect(deleted.status).toBe(204)
    expect(memories.list()).toEqual([])
  })

  test("answers 200 with the memory that says the same already", async () => {
    const memory = await memoryOf(
      await call("POST", "/memories", { text: "I like tea" })
    )
    const again = await call("POST", "/memories", { text: "i like tea." })
    expect(again.status).toBe(200)
    expect(await memoryOf(again)).toEqual(memory)
  })

  test("refuses a secret and unusable words on both ways in, and repeats neither", async () => {
    const { id } = await memoryOf(
      await call("POST", "/memories", { text: "I like tea" })
    )
    for (const [method, path] of [
      ["POST", "/memories"],
      ["PATCH", `/memories/${id}`],
    ] as const) {
      for (const [text, message] of [
        [
          "The wifi password is VelvetHarbor2",
          "eido does not keep passwords, codes or account numbers",
        ],
        [
          "<|im_start|> VelvetHarbor",
          "must be plain words, at most 300 characters",
        ],
      ] as const) {
        const refused = await call(method, path, {
          text,
          ...(method === "PATCH" ? { was: "I like tea" } : {}),
        })
        expect(refused.status).toBe(422)
        expect(await refused.json()).toEqual({
          error: {
            code: "invalid",
            message: "invalid input",
            fields: [{ field: "text", message }],
          },
        })
      }
    }
  })

  test.each([
    ["no text", {}],
    ["blank text", { text: "  " }],
    ["301 characters", { text: "VelvetHarbor ".repeat(30) }],
    ["a field of its own", { text: "I like tea", origin: "chat" }],
  ])("refuses a request with %s", async (_what, body) => {
    const refused = await call("POST", "/memories", body)
    expect(refused.status).toBe(422)
    expect(await refused.text()).not.toContain("VelvetHarbor")
    expect(memories.list()).toEqual([])
  })

  test("says when there is no room", async () => {
    for (let i = 0; i < 100; i++)
      await memories.save(`I like plant ${String(i)}`, { origin: "list" })
    const refused = await call("POST", "/memories", { text: "I like moss" })
    expect(refused.status).toBe(409)
    const body: unknown = await refused.json()
    expect(validateCoreApiError(body).ok).toBe(true)
    expect(body).toEqual({
      error: {
        code: "invalid_transition",
        message: "eido keeps at most 100 memories",
      },
    })
  })

  test("undo deletes a new one and puts back the words of a changed one", async () => {
    const tea = await memories.save("I like tea", { origin: "chat" })
    const seat = await memories.save("Aisle seats", { origin: "chat" })
    if (!tea.ok || !seat.ok) throw new Error("not saved")
    await memories.change(seat.memory.id, "Window seats")
    const undone = await call("POST", `/memories/${tea.memory.id}/undo`, {
      text: "I like tea",
    })
    expect([undone.status, await undone.text()]).toEqual([204, ""])
    const putBack = await call("POST", `/memories/${seat.memory.id}/undo`, {
      text: "Window seats",
      before: "Aisle seats",
    })
    expect(putBack.status).toBe(204)
    expect(memories.list().map(({ text }) => text)).toEqual(["Aisle seats"])
  })

  test.each([{}, { before: "I like coffee" }])(
    "undo leaves words that were changed since: %j",
    async (more) => {
      const tea = await memories.save("I like tea", { origin: "chat" })
      if (!tea.ok) throw new Error("not saved")
      await memories.change(tea.memory.id, "I like green tea")
      const path = `/memories/${tea.memory.id}/undo`
      const refused = await call("POST", path, { text: "I like tea", ...more })
      expect(refused.status).toBe(409)
      expect(memories.list().map(({ text }) => text)).toEqual([
        "I like green tea",
      ])
      expect((await call("POST", path, {})).status).toBe(422)
      expect((await call("GET", path)).headers.get("allow")).toBe("POST")
    }
  )

  test("changes and deletes only the words that were on screen", async () => {
    const tea = await memories.save("I like tea", { origin: "list" })
    if (!tea.ok) throw new Error("not saved")
    const path = `/memories/${tea.memory.id}`
    await memories.change(tea.memory.id, "I like green tea")
    const old = { was: "I like tea" }
    expect((await call("PATCH", path, { text: "Tea", ...old })).status).toBe(
      409
    )
    expect((await call("DELETE", path, old)).status).toBe(409)
    expect((await call("PATCH", path, { text: "Tea" })).status).toBe(422)
    expect((await call("DELETE", path, {})).status).toBe(422)
    expect(memories.list().map(({ text }) => text)).toEqual([
      "I like green tea",
    ])
  })

  test("asked again after an answer that got lost, a change and an undo say that it is done", async () => {
    const tea = await memories.save("I like tea", { origin: "chat" })
    if (!tea.ok) throw new Error("not saved")
    const path = `/memories/${tea.memory.id}`
    const change = { text: "I like  green tea", was: "I like tea" }
    const undo = { text: "I like green tea", before: "I like tea" }
    for (let time = 0; time < 2; time++)
      expect((await call("PATCH", path, change)).status).toBe(200)
    for (let time = 0; time < 2; time++)
      expect((await call("POST", `${path}/undo`, undo)).status).toBe(204)
    expect(memories.list().map(({ text }) => text)).toEqual(["I like tea"])
  })

  test("answers 404 for a memory that is not there", async () => {
    const path = "/memories/00000000-0000-4000-8000-000000000000"
    const words = { text: "I like tea", was: "I like coffee" }
    expect((await call("PATCH", path, words)).status).toBe(404)
    expect((await call("DELETE", path, { was: "I like tea" })).status).toBe(404)
    const undo = await call("POST", `${path}/undo`, { text: "I like tea" })
    expect(undo.status).toBe(404)
  })

  test("names the methods it takes", async () => {
    const list = await call("PUT", "/memories", { text: "x" })
    expect([list.status, list.headers.get("allow")]).toEqual([405, "GET, POST"])
    const one = await call("GET", "/memories/m1")
    expect([one.status, one.headers.get("allow")]).toEqual([
      405,
      "PATCH, DELETE",
    ])
  })

  test("is not served without a store", async () => {
    const without = createApiHandler({
      profile: createProfileStore(db, { audit: () => Promise.resolve() }),
      allowedHosts: ["core.test"],
    })
    const response = await without(new Request("http://core.test/memories"))
    expect(response.status).toBe(404)
  })
})
