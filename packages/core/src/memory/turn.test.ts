import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, test } from "vitest"
import { openDataDb } from "../ledger/db"
import { createMemoryStore } from "./store"
import { fakeModel, picked } from "./capture.test-support"
import { queueForTurns, turnMemories } from "./turn"
import type { MemoryStore } from "./types"

let dir: string
let db: DatabaseSync
let store: MemoryStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-memory-turn-"))
  db = openDataDb(join(dir, "eido-data.db"))
  store = createMemoryStore({ db })
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

async function typed(text: string): Promise<string> {
  const saved = await store.save(text, { origin: "list" })
  if (!saved.ok) throw new Error("not kept")
  return saved.memory.id
}
const leftOut = (): unknown[] =>
  db
    .prepare("SELECT turn_id FROM conversation_turns_left_out ORDER BY turn_id")
    .all()
    .map((row) => row["turn_id"])
const turn = (earlier: string[] = []) =>
  turnMemories({ store, question: "q2", earlier, typed: true })

test("an answer is linked to what its prompt held and to what the earlier turns were written with", async () => {
  const tea = await typed("I like tea")
  const short = await typed("I prefer short answers")
  const other = await typed("I work on Tuesdays")
  await store.used("a1", [tea])
  const { memory, link } = turn(["q1", "a1"])
  memory.onUsed?.([{ id: short, text: "I prefer short answers" }])
  await link("a2", {})
  expect(store.usedBy(["a2"]).sort()).toEqual([tea, short].sort())
  await store.remove(other)
  expect(leftOut()).toEqual([])
  await store.remove(tea)
  expect(leftOut()).toEqual(["a1", "a2"])
})

test("an answer that says what it kept goes with it", async () => {
  const id = await typed("I like tea")
  await turn().link("a2", {
    remembered: [{ id, text: "I like tea", suggestsRule: false }],
  })
  await store.remove(id)
  expect(leftOut()).toEqual(["a2"])
})

test.each(["changed", "deleted"])(
  "a memory %s while the answer was written leaves the answer out",
  async (how) => {
    const id = await typed("I like tea")
    await store.used("a1", [id])
    const { link } = turn(["a1"])
    await (how === "changed"
      ? store.change(id, "I like coffee")
      : store.remove(id))
    await link("a2", {})
    expect(leftOut()).toEqual(["a1", "a2"])
  }
)

test("only a typed question can save one", () => {
  const given = (isTyped: boolean) =>
    turnMemories({ store, question: "q2", earlier: [], typed: isTyped }).memory
  expect(given(true).remember).toBeTypeOf("function")
  expect(given(false)).not.toHaveProperty("remember")
})

test("an answer to words that were kept already goes with that memory", async () => {
  const id = await typed("I like tea")
  const { memory, link } = turn()
  const model = fakeModel({ "ask.remember": picked(["I like tea"]) })
  expect(await memory.remember?.("I like tea", model.queue)).toMatchObject({
    remembered: [],
  })
  await store.remove(id)
  await link("a2", {})
  expect(leftOut()).toEqual(["a2", "q2"])
})

test("a prompt of turns that said a memory, or were written with one, stays on this Mac", async () => {
  const id = await typed("I like tea")
  await store.used("a1", [id])
  await store.save("I work on Tuesdays", { origin: "chat", turn: "q3" })
  const sent = async (...ids: string[]) => {
    const model = fakeModel({ "ask.route": "{}" })
    await queueForTurns(
      model.queue,
      store,
      ids.map((each) => ({ id: each }))
    ).run("foreground", (client) =>
      client.complete({ kind: "ask.route", system: "", messages: [] })
    )
    return model.requests[0]?.onMac
  }
  expect(await sent("q1", "a1")).toBe(true)
  expect(await sent("q3")).toBe(true)
  expect(await sent("q1")).toBeUndefined()
})
