import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, test } from "vitest"
import type { InferenceQueue } from "../inference/queue"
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
const idle = fakeModel({}).queue
const said = (id: string, text = "What is new?") => ({ id, text })
const turn = (earlier: string[] = [], question = "What is new?") =>
  turnMemories({
    store,
    queue: idle,
    question: said("q2", question),
    earlier: earlier.map((id) => said(id)),
    typed: true,
  })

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
    turnMemories({
      store,
      queue: idle,
      question: said("q2"),
      earlier: [],
      typed: isTyped,
    }).memory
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

test("an answer to a question that repeats a memory, or read a turn that does, goes with it", async () => {
  const tea = await typed("I like tea")
  await turn([], "Forget that I like tea").link("a2", {})
  await turnMemories({
    store,
    queue: idle,
    question: said("q4"),
    earlier: [said("q3", "I'm told you like tea")],
    typed: false,
  }).link("a4", {})
  await store.remove(tea)
  expect(leftOut()).toEqual(["a2", "a4", "q2"])
})

test("a question that says a memory is left out with its answer when that is deleted as it is asked", async () => {
  const tea = await typed("I like tea")
  const { link } = turn([], "Do I like tea?")
  await store.remove(tea)
  await link("a2", {})
  expect(leftOut()).toEqual(["a2", "q2"])
})

test("an answer to the question that changes a memory stays in use", async () => {
  await typed("I like tea")
  const words = "I like coffee, not that I like tea"
  const { memory, link } = turn([], words)
  const model = fakeModel({
    "ask.remember": picked([{ words, replaces: 1 }]),
  })
  const captured = await memory.remember?.(words, model.queue)
  expect(captured?.remembered[0]?.before).toBe("I like tea")
  await link("a2", captured ?? {})
  expect(leftOut()).toEqual([])
})

test("a prompt of turns that said a memory, or were written with one, stays on this Mac", async () => {
  const id = await typed("I like tea")
  await store.used("a1", [id])
  await store.save("I work on Tuesdays", { origin: "chat", turn: "q3" })
  const marked = async (
    given: (queue: InferenceQueue) => InferenceQueue
  ): Promise<boolean | undefined> => {
    const model = fakeModel({ "ask.route": "{}" })
    await given(model.queue).run("foreground", (client) =>
      client.complete({ kind: "ask.route", system: "", messages: [] })
    )
    return model.requests[0]?.onMac
  }
  const nothing = said("q1")
  const tea = "Are you sure I like tea?"
  for (const [turns, expected] of [
    [[nothing, said("a1")], true],
    [[said("q3")], true],
    [[nothing, said("q5", tea)], true],
    [[nothing], undefined],
  ] as const) {
    expect(await marked((queue) => queueForTurns(queue, store, turns))).toBe(
      expected
    )
    expect(
      await marked(
        (queue) =>
          turnMemories({
            store,
            queue,
            question: nothing,
            earlier: turns,
            typed: false,
          }).queue
      )
    ).toBe(expected)
  }
  // The question alone, which is no earlier turn.
  expect(
    await marked(
      (queue) =>
        turnMemories({
          store,
          queue,
          question: said("q6", tea),
          earlier: [],
          typed: false,
        }).queue
    )
  ).toBe(true)
})

test("the answer to a message that corrects a memory stays, without the old words' turns", async () => {
  await typed("I like short answers")
  const { memory, link } = turnMemories({
    store,
    queue: idle,
    question: said("q2", "No, I like long answers. Why is the sky blue?"),
    earlier: [said("q1", "I like short answers")],
    typed: true,
  })
  const model = fakeModel({
    "ask.remember": picked([{ words: "I like long answers", replaces: 1 }]),
  })
  const captured = await memory.remember?.(
    "No, I like long answers. Why is the sky blue?",
    model.queue
  )
  expect(captured?.remembered[0]).toMatchObject({ text: "I like long answers" })
  await link("a2", captured ?? {})
  expect(leftOut()).toEqual([])
})
