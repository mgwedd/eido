import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { validateCoreApiMemory } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { unitKey } from "../access/units"
import {
  contentOf,
  rawTurn,
  stubModel,
  summarizingModel,
  words,
} from "../conversation/conversation.test-support"
import { dispatchCommand } from "../conversation/command"
import { compactConversation } from "../conversation/compact"
import { runDigestSweep, storedSummary } from "../conversation/digest"
import { openConversationIndex } from "../conversation/search-index"
import { createConversationStore } from "../conversation/store"
import type { ConversationStore } from "../conversation/store"
import { openDataDb } from "../ledger/db"
import { LEDGER_MIGRATIONS, LEDGER_SCHEMA_VERSION } from "../ledger/migration"
import { openIndex } from "../index/schema"
import { createMemoryStore } from "./store"
import type { MemorySaved, MemoryStore } from "./types"

let dir: string
let clock: Date
let db: DatabaseSync
let index: DatabaseSync
let conversations: ConversationStore
let memories: MemoryStore

const open = (): void => {
  db = openDataDb(join(dir, "eido-data.db"))
  index = openConversationIndex(join(dir, "conversation-index.db"))
  const now = (): Date => clock
  conversations = createConversationStore({ db, index, now })
  memories = createMemoryStore({ db, conversations, now })
}
const close = (): void => {
  db.close()
  index.close()
}
const restart = (): void => {
  close()
  open()
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-memory-"))
  clock = new Date("2030-01-01T10:00:00.000Z")
  open()
})
afterEach(() => {
  close()
  rmSync(dir, { recursive: true, force: true })
})

/** The memory a write came to; a refusal fails the test. */
function kept(saved: MemorySaved | undefined) {
  if (saved?.ok !== true) throw new Error("not kept")
  return saved.memory
}
const typed = async (text: string) =>
  kept(await memories.save(text, { origin: "list" }))
const say = (n: number, text: string, conversation = "c1") =>
  conversations.appendTurn(conversation, rawTurn(n, text))
const read = (conversation = "c1") =>
  conversations.turnsForModel(conversation).map((turn) => turn.id)
const found = (query: string) =>
  conversations
    .searchConversations(query)
    .map((hit) => hit.turnId ?? `digest ${hit.conversationId}`)
/** What the index file itself holds, whatever the store lets through. */
const indexed = () =>
  index
    .prepare(
      "SELECT DISTINCT coalesce(turn_id, 'digest ' || conversation_id) AS id FROM passages ORDER BY id"
    )
    .all()
    .map((row) => String(row["id"]))
const sweep = (model = summarizingModel("They planned a garden.")) => {
  clock = new Date(clock.getTime() + 2 * 3_600_000)
  return runDigestSweep(conversations, {
    queue: model.queue,
    timezone: "Etc/UTC",
    now: () => clock,
    failures: new Map(),
  })
}

describe("the migration", () => {
  test("adds memories to a database at the version before, and keeps its turns in use", () => {
    const path = join(dir, "older.db")
    const old = openIndex(path)
    for (const sql of LEDGER_MIGRATIONS.slice(0, -1)) old.exec(sql)
    old
      .prepare("INSERT INTO ledger_schema (id, version) VALUES (1, ?)")
      .run(LEDGER_MIGRATIONS.length - 1)
    old.exec(
      `INSERT INTO conversations (id, created_at, last_activity_at) VALUES ('c1', '2030-01-01T00:00:00Z', '2030-01-01T00:00:00Z');
       INSERT INTO conversation_turns (id, conversation_id, seq, role, text, at, sources_json) VALUES ('t1', 'c1', 0, 'user', 'An old question.', '2030-01-01T00:00:00Z', '[]')`
    )
    old.close()

    const next = openDataDb(path)
    const oldIndex = openConversationIndex(join(dir, "older-index.db"))
    try {
      expect(
        next.prepare("SELECT version FROM ledger_schema").get()?.["version"]
      ).toBe(LEDGER_SCHEMA_VERSION)
      const store = createConversationStore({ db: next, index: oldIndex })
      expect(store.turnsForModel("c1").map((turn) => turn.text)).toEqual([
        "An old question.",
      ])
      expect(createMemoryStore({ db: next }).list()).toEqual([])
    } finally {
      next.close()
      oldIndex.close()
    }
  })

  test("the tables themselves refuse to forget a memory whose turns are still linked", async () => {
    const memory = kept(
      await memories.save("I like ferns", { origin: "chat", turn: "t1" })
    )
    expect(() =>
      db.prepare("DELETE FROM memories WHERE id = ?").run(memory.id)
    ).toThrow(/FOREIGN KEY/)
    expect(() =>
      db
        .prepare("UPDATE memories SET text = 'I like moss' WHERE id = ?")
        .run(memory.id)
    ).toThrow(/still linked/)
    expect(() =>
      db
        .prepare("UPDATE memories SET origin = 'list' WHERE id = ?")
        .run(memory.id)
    ).toThrow(/where it came from/)
    await memories.remove(memory.id)
    expect(() => db.exec("DELETE FROM conversation_turns_left_out")).toThrow(
      /stays left out/
    )
  })
})

describe("saving", () => {
  test("lists the newest first, in the shape the API serves", async () => {
    const first = await typed("I like short emails")
    const second = await typed("Ask me before you book travel")
    clock = new Date("2030-01-02T10:00:00.000Z")
    const third = kept(
      await memories.save("No calls before 10 AM", {
        origin: "chat",
        turn: "t1",
      })
    )
    expect(memories.list()).toEqual([third, second, first])
    expect(memories.list().map(validateCoreApiMemory)).toEqual(
      [third, second, first].map((value) => ({ ok: true, value }))
    )
    expect(second.suggestsRule).toBe(true)
    expect(third).toEqual({
      id: third.id,
      text: "No calls before 10 AM",
      origin: "chat",
      savedAt: "2030-01-02T10:00:00.000Z",
      suggestsRule: false,
    })
    restart()
    expect(memories.list()).toEqual([third, second, first])
  })

  test("the same words again are the same memory, and their turn is linked to it", async () => {
    const memory = await typed("I like short emails.")
    expect(
      await memories.save("i like  short emails", {
        origin: "chat",
        turn: "t1",
      })
    ).toEqual({ ok: true, memory, known: true })
    expect(memories.list()).toHaveLength(1)
    expect(memories.usedBy(["t1", "t2"])).toEqual([memory.id])
  })

  test("refuses a password and unusable words by every way in, and keeps nothing of them", async () => {
    const memory = await typed("I like short emails")
    const secret = "The wifi password is VelvetHarbor2"
    const unusable = "I like\u200b tea"
    for (const [text, reason] of [
      [secret, "secret"],
      [unusable, "unusable"],
    ] as const) {
      const refused = { ok: false, reason }
      expect(await memories.save(text, { origin: "list" })).toEqual(refused)
      expect(await memories.save(text, { origin: "chat", turn: "t1" })).toEqual(
        refused
      )
      expect(await memories.change(memory.id, text)).toEqual(refused)
    }
    expect(memories.list()).toEqual([memory])
    expect(memories.usedBy(["t1"])).toEqual([])
  })

  test("the 101st memory is refused, words already there are not, and room can be made", async () => {
    for (let i = 0; i < 100; i++) await typed(`I like plant ${String(i)}`)
    expect(await memories.save("I like moss", { origin: "list" })).toEqual({
      ok: false,
      reason: "full",
    })
    expect(
      await memories.save("I like plant 7", { origin: "list" })
    ).toMatchObject({ ok: true, known: true })
    await memories.remove(memories.list()[0]?.id ?? "")
    expect(
      await memories.save("I like moss", { origin: "list" })
    ).toMatchObject({ ok: true })
    expect(memories.list()).toHaveLength(100)
  })

  test("two saves of the same words at once give one memory", async () => {
    const [a, b] = await Promise.all([
      memories.save("I like ferns", { origin: "list" }),
      memories.save("I like ferns", { origin: "list" }),
    ])
    expect(kept(a).id).toBe(kept(b).id)
    expect(memories.list()).toHaveLength(1)
  })
})

describe("changing", () => {
  test("says what it was, keeps where it came from, and is unknown without a memory", async () => {
    const memory = await typed("I like short emails")
    clock = new Date("2030-01-05T10:00:00.000Z")
    const after = {
      ...memory,
      text: "Ask me before long emails",
      changedAt: "2030-01-05T10:00:00.000Z",
      suggestsRule: true,
    }
    expect(
      await memories.change(memory.id, " Ask me before long emails ")
    ).toEqual({ ok: true, memory: after, before: "I like short emails" })
    expect(memories.list()).toEqual([after])
    expect(
      await memories.change(
        "00000000-0000-4000-8000-000000000000",
        "I like tea"
      )
    ).toBeUndefined()
  })

  test("changes and forgets only what still says the words it is given", async () => {
    const { id } = await typed("I like tea")
    await memories.change(id, "I like green tea")
    expect(
      await memories.change(id, "I like coffee", { was: "I like tea" })
    ).toBeUndefined()
    expect(await memories.remove(id, "I like tea")).toBe(false)
    expect(memories.list().map(({ text }) => text)).toEqual([
      "I like green tea",
    ])
    expect(await memories.remove(id, "I like green tea")).toBe(true)
  })

  test("the words it already has write nothing and leave no turn out", async () => {
    await say(1, "I like short emails")
    const memory = kept(
      await memories.save("I like short emails", { origin: "chat", turn: "t1" })
    )
    expect(
      await memories.change(memory.id, "I like short emails", { turn: "t3" })
    ).toEqual({ ok: true, memory, known: true })
    expect(read()).toEqual(["t1"])
    expect(memories.usedBy(["t3"])).toEqual([memory.id])
  })

  test("leaves out the turns made with the old words, but not the one that changed it", async () => {
    await say(1, "I like short emails")
    await say(2, "Kept: short emails.")
    await say(3, "Actually, I like long emails")
    const memory = kept(
      await memories.save("I like short emails", { origin: "chat", turn: "t1" })
    )
    await memories.used("t2", [memory.id])
    // Linked already, as when its answer was tried twice.
    await memories.used("t3", [memory.id])
    await memories.change(memory.id, "I like long emails", { turn: "t3" })

    expect(read()).toEqual(["t3"])
    expect(memories.usedBy(["t1", "t2", "t3"])).toEqual([memory.id])
    expect(memories.usedBy(["t1", "t2"])).toEqual([])
    expect(found("emails")).toEqual(["t3"])

    // Undone from the list: no turn says the words that are back.
    await memories.change(memory.id, "I like short emails")
    expect(read()).toEqual([])
  })
})

describe("forgetting", () => {
  /** A chat that said one memory, was answered with it, and went on to something else. */
  async function gardenChat() {
    await say(1, "Remember I like ferns")
    await say(2, "Kept: you like ferns.")
    await say(3, "Plan the garden")
    await say(4, "Ferns by the wall.")
    await say(5, "What about tomatoes?")
    await say(6, "Tomatoes want sun.", "c2")
    const ferns = kept(
      await memories.save("I like ferns", { origin: "chat", turn: "t1" })
    )
    await memories.used("t2", [ferns.id])
    await memories.used("t4", [ferns.id])
    return ferns
  }

  test("reaches the turns, the digest and the search, and stays that way after a restart", async () => {
    const ferns = await gardenChat()
    expect((await sweep()).built).toEqual(["c1", "c2"])
    expect(found("ferns")).toEqual(expect.arrayContaining(["t1", "t2", "t4"]))

    expect(await memories.remove(ferns.id)).toBe(true)
    expect(await memories.remove(ferns.id)).toBe(false)
    const after = (): void => {
      expect(memories.list()).toEqual([])
      expect(read()).toEqual(["t3", "t5"])
      expect(conversations.getConversationDigest("c1")).toBeUndefined()
      expect(conversations.digestStart("c1")).toBeUndefined()
      expect(
        conversations.retrieveContext("garden").map((hit) => hit.conversationId)
      ).toEqual(["c2"])
      expect(found("ferns")).toEqual([])
      expect(indexed()).toEqual(["digest c2", "t3", "t5", "t6"])
      // The owner's own transcript is whole.
      expect(conversations.getTurns("c1").map((turn) => turn.id)).toEqual([
        "t1",
        "t2",
        "t3",
        "t4",
        "t5",
      ])
    }
    after()
    restart()
    after()
  })

  test("the next digest is built once, from what remains", async () => {
    const ferns = await gardenChat()
    await sweep()
    await memories.remove(ferns.id)

    const model = summarizingModel("They planned a garden.")
    expect((await sweep(model)).built).toEqual(["c1"])
    expect(model.requests.map(contentOf).join()).not.toMatch(/ferns/iu)
    expect(conversations.digestStart("c1")?.coveredTurns).toBe(2)
    expect((await sweep()).built).toEqual([])

    // A new turn folds into that digest, though the transcript counts more turns than it does.
    await say(7, "And beans?")
    const again = summarizingModel("They planned a garden.")
    expect((await sweep(again)).built).toEqual(["c1"])
    expect(contentOf(again.requests[0])).toContain("Summary so far")
    expect(contentOf(again.requests[0])).not.toContain("tomatoes")
  })

  test("a chat with no turn left to read has no digest, and is not asked for one", async () => {
    await say(1, "I like ferns")
    const ferns = kept(
      await memories.save("I like ferns", { origin: "chat", turn: "t1" })
    )
    await sweep()
    await memories.remove(ferns.id)
    expect((await sweep()).built).toEqual([])
    expect(conversations.fingerprint("c1")).toBeUndefined()
  })

  test("reaches turns that say it and that nothing links, with their answers", async () => {
    await say(1, "I'm allergic to peanuts, what can I eat?")
    await say(2, "Avoid satay sauce.")
    await say(3, "Are peanuts nuts?")
    await say(4, "Forget that I am allergic to peanuts")
    await say(5, "Which nuts are cheap?")
    await say(6, "You are allergic to peanuts.", "c2")
    await say(7, "Thanks", "c2")
    // Said first, and added to the list only then.
    const peanuts = await typed("I am allergic to peanuts")
    await sweep()
    await memories.remove(peanuts.id)
    expect([read(), read("c2")]).toEqual([["t3", "t5"], ["t7"]])
    expect(found("allergic")).toEqual([])
    expect(found("satay")).toEqual([])
    expect(conversations.getConversationDigest("c1")).toBeUndefined()
  })

  test("a change leaves out turns that say the old words, but not the one that changes them", async () => {
    await say(1, "Forget that I like tea")
    await say(5, "Is tea healthy?")
    await say(3, "I like coffee, not that I like tea")
    const tea = await typed("I like tea")
    await memories.change(tea.id, "I like coffee", { turn: "t3" })
    expect(read()).toEqual(["t5", "t3"])
  })

  test("leaves the digest of a chat alone whose turns were left out before", async () => {
    await say(1, "I like ferns and I like tea")
    await say(3, "Plan the garden")
    const ferns = await typed("I like ferns")
    const tea = await typed("I like tea")
    await memories.remove(ferns.id)
    await sweep()
    await memories.remove(tea.id)
    expect(conversations.getConversationDigest("c1")).toBeDefined()
  })

  test("a turn made with two memories goes with either", async () => {
    await say(1, "Plan my week")
    const tea = await typed("I like tea")
    const ferns = await typed("I like ferns")
    await memories.used("t1", [tea.id, ferns.id])
    expect(memories.usedBy(["t1"])).toEqual([tea.id, ferns.id].sort())
    await memories.remove(tea.id)
    expect(read()).toEqual([])
  })

  test("/compact reads and sums up only what remains", async () => {
    await say(1, `Remember I like ferns ${words(300)}`)
    await say(5, `Noted ${words(300)}`)
    await say(3, `Plan ${words(300)}`)
    await say(4, "The newest turn")
    const ferns = kept(
      await memories.save("I like ferns", { origin: "chat", turn: "t1" })
    )
    await memories.remove(ferns.id)
    const model = summarizingModel()
    const outcome = await dispatchCommand("/compact", "c1", {
      store: conversations,
      timezone: "Etc/UTC",
      queue: model.queue,
      options: { thresholdTokens: 400, keepRecentTokens: 100 },
    })
    expect(outcome).toMatchObject({
      reply: "Compacted 2 earlier turns; dates and sources kept",
    })
    expect(model.requests.map(contentOf).join()).not.toContain("ferns")
  })

  test("deletes what a model made of it for the access rules, and of nothing else", async () => {
    const tea = await typed("I like tea")
    const ferns = await typed("I like ferns")
    const keys = [tea, ferns].map(({ id }) => unitKey({ area: "memories", id }))
    for (const key of [...keys, "docs:d1"]) {
      db.prepare(
        "INSERT INTO access_items (item, version, made_at) VALUES (?, 'v1', '2030-01-01T00:00:00Z')"
      ).run(key)
      db.prepare(
        "INSERT INTO access_topics (item, topic, sure) VALUES (?, 'garden', 90)"
      ).run(key)
      db.prepare(
        "INSERT INTO access_summaries (item, cap, hide, maker, text) VALUES (?, 80, '', 'm', 'A taste.')"
      ).run(key)
    }
    const left = (table: string) =>
      db
        .prepare(`SELECT item FROM ${table} ORDER BY item`)
        .all()
        .map((row) => row["item"])
    await memories.remove(tea.id)
    const without = ["docs:d1", keys[1]]
    expect(left("access_items")).toEqual(without)
    expect(left("access_topics")).toEqual(without)
    expect(left("access_summaries")).toEqual(without)
    await memories.change(ferns.id, "I like moss")
    expect(left("access_summaries")).toEqual(["docs:d1"])
  })
})

describe("what was under way when a memory went", () => {
  test("an answer written with it is left out from the moment it is stored", async () => {
    const ferns = await typed("I like ferns")
    await say(1, "Plan the garden")
    await memories.remove(ferns.id)
    await memories.used("t2", [ferns.id])
    await say(2, "Ferns by the wall.")
    expect(read()).toEqual(["t1"])
    expect(indexed()).toEqual(["t1"])
  })

  test("so is one that was stored first", async () => {
    const ferns = await typed("I like ferns")
    const tea = await typed("I like tea")
    await say(1, "Plan the garden")
    await memories.remove(ferns.id)
    await say(2, "Ferns by the wall.")
    await memories.used("t2", [tea.id, ferns.id])
    expect(read()).toEqual(["t1"])
    expect(indexed()).toEqual(["t1"])
  })

  test("so is one written with the words from before a change", async () => {
    const memory = await typed("I like ferns")
    await say(1, "Plan the garden")
    await memories.change(memory.id, "I like moss")
    await memories.used("t2", [memory])
    await say(2, "Ferns by the wall.")
    const now = memories.list()
    await memories.used("t4", now)
    await say(4, "Moss by the wall.")
    expect(read()).toEqual(["t1", "t4"])
  })

  test("a summary an ask was writing is not kept", async () => {
    await say(1, `I like ferns ${words(300)}`)
    await say(5, `Noted ${words(300)}`)
    await say(3, "The newest turn")
    const ferns = kept(
      await memories.save("I like ferns", { origin: "chat", turn: "t1" })
    )
    const model = stubModel(() => JSON.stringify({ summary: "Likes ferns." }))
    // The ask read its turns before the owner deleted the memory, and the model answers after.
    const asking = compactConversation(
      conversations.turnsForModel("c1"),
      { thresholdTokens: 400, keepRecentTokens: 100 },
      {
        queue: model.queue,
        timezone: "Etc/UTC",
        stored: storedSummary(conversations, "c1", () => clock),
      }
    )
    await memories.remove(ferns.id)
    const { turns } = await asking
    expect(turns.map(({ id }) => id)).toEqual(["t5", "t3"])
    expect(conversations.getConversationDigest("c1")).toBeUndefined()
    expect(indexed()).toEqual(["t3", "t5"])
  })

  test("nor is a digest the idle job was building, and its next run makes a clean one", async () => {
    await say(1, "I like ferns")
    await say(3, "Plan the garden")
    const ferns = kept(
      await memories.save("I like ferns", { origin: "chat", turn: "t1" })
    )
    const building = sweep(summarizingModel("Likes ferns."))
    await memories.remove(ferns.id)
    expect(await building).toEqual({ built: [], failed: [] })
    expect(conversations.getConversationDigest("c1")).toBeUndefined()
    expect((await sweep()).built).toEqual(["c1"])
    expect(conversations.digestStart("c1")).toEqual({
      summary: "They planned a garden.",
      coveredTurns: 1,
    })
  })

  describe("a stop before the search index was cleaned", () => {
    // Without the conversation store the commit happens and the clean-up does not.
    const removeAndStop = (id: string) => createMemoryStore({ db }).remove(id)

    test("is made good by the next start, and the search gives nothing away until then", async () => {
      await say(1, "I like ferns")
      await say(3, "Plan the garden")
      const ferns = kept(
        await memories.save("I like ferns", { origin: "chat", turn: "t1" })
      )
      await sweep()
      await removeAndStop(ferns.id)
      expect(indexed()).toEqual(["digest c1", "t1", "t3"])
      expect(found("ferns")).toEqual([])
      expect(found("planned")).toEqual([])
      restart()
      expect(indexed()).toEqual(["t3"])
    })

    test("is seen also when the index holds the right number of turns", async () => {
      await say(1, "I like ferns")
      await say(5, "Plan the garden")
      const ferns = kept(
        await memories.save("I like ferns", { origin: "chat", turn: "t1" })
      )
      await removeAndStop(ferns.id)
      // Stored, and the stop came before it was indexed.
      db.prepare(
        "INSERT INTO conversation_turns (id, conversation_id, seq, role, text, at, sources_json) VALUES ('t3', 'c1', 2, 'user', 'And beans?', '2030-01-01T00:00:00Z', '[]')"
      ).run()
      restart()
      expect(indexed()).toEqual(["t3", "t5"])
    })
  })
})

describe("what fails after the change is written", () => {
  /** A store whose search index, checkpoint or follow-up fails, as named. */
  function failing(step: "search_index" | "checkpoint" | "on_change") {
    const failed: unknown[] = []
    const down = () => {
      throw new Error("disk full")
    }
    const store = createMemoryStore({
      db:
        step !== "checkpoint"
          ? db
          : new Proxy(db, {
              get(target, name) {
                if (name === "exec")
                  return (sql: string) =>
                    sql.includes("wal_checkpoint") ? down() : target.exec(sql)
                const value: unknown = Reflect.get(target, name, target)
                return typeof value === "function"
                  ? (value.bind(target) as unknown)
                  : value
              },
            }),
      conversations: {
        dropLeftOut:
          step === "search_index" ? down : () => conversations.dropLeftOut(),
      },
      ...(step === "on_change"
        ? { onChange: () => Promise.reject(new Error("disk full")) }
        : {}),
      log: (event, fields) => failed.push([event, fields]),
    })
    return { store, failed }
  }

  test.each(["search_index", "checkpoint", "on_change"] as const)(
    "%s: the caller hears of the change, which stands",
    async (step) => {
      const { store, failed } = failing(step)
      const ferns = await typed("I like ferns")
      await memories.used("t1", [ferns.id])
      await say(1, "Ferns by the wall.")
      const changed = await store.change(ferns.id, "I like moss")
      expect(changed).toMatchObject({ ok: true, before: "I like ferns" })
      expect(memories.list().map(({ text }) => text)).toEqual(["I like moss"])
      expect(await store.remove(ferns.id)).toBe(true)
      expect(memories.list()).toEqual([])
      expect(failed).toEqual([
        ["memory_follow_up_failed", { step }],
        ["memory_follow_up_failed", { step }],
      ])
      restart()
      expect(indexed()).toEqual([])
    }
  )

  test("a saved memory is reported although its follow-up fails", async () => {
    const { store } = failing("on_change")
    expect(await store.save("I like tea", { origin: "list" })).toMatchObject({
      ok: true,
    })
  })
})

describe("the bytes on disk", () => {
  /** Every file beside the database, journals and logs too. */
  const onDisk = (words: string): boolean =>
    readdirSync(dir).some((name) =>
      readFileSync(join(dir, name)).includes(words)
    )

  test.each(["DELETE", "WAL"])(
    "hold no word of a deleted or changed memory (journal mode %s)",
    async (mode) => {
      db.exec(`PRAGMA journal_mode = ${mode}`)
      // Enough of them that the table's pages split.
      const all = []
      for (let i = 0; i < 60; i++)
        all.push(
          await typed(`Quillwort ${String(i)} of ${"the garden ".repeat(20)}`)
        )
      expect(onDisk("Quillwort")).toBe(true)
      for (const [i, memory] of all.entries())
        if (i % 2 === 0) await memories.remove(memory.id)
        else await memories.change(memory.id, `Moss ${String(i)}`)
      expect(onDisk("Moss 59")).toBe(true)
      expect(onDisk("Quillwort")).toBe(false)
    }
  )

  test("the connection's own setting is back for the other stores", async () => {
    const setting = () => db.prepare("PRAGMA secure_delete").get()
    const before = setting()
    await memories.remove((await typed("I like ferns")).id)
    expect(setting()).toEqual(before)
  })
})
