import { rmSync } from "node:fs"
import { afterEach, describe, expect, it } from "vitest"
import { compactConversation } from "./compact"
import {
  rawTurn,
  storeFixture,
  summarizingModel,
  words,
} from "./conversation.test-support"
import type { StoreFixture } from "./conversation.test-support"

let fixture: StoreFixture
afterEach(() => {
  fixture.cleanup()
})

async function seed(): Promise<StoreFixture> {
  fixture = storeFixture()
  const { store } = fixture
  await store.appendTurn(
    "c1",
    rawTurn(1, "Please review the zebrafish lease renewal.")
  )
  await store.appendTurn(
    "c1",
    rawTurn(2, "The renewal asks for roof repair before March.")
  )
  await store.appendTurn(
    "c2",
    rawTurn(3, "Did we ever repair the roof last year?")
  )
  await store.appendTurn(
    "c2",
    rawTurn(
      4,
      "Plumbing notes go here, and a long tail of other unrelated words that dilute the score, and a single mention of the lease."
    )
  )
  await store.appendTurn("c3", rawTurn(5, "Lease lease lease."))
  return fixture
}

describe("raw transcript storage", () => {
  it("returns turns in order with their sources", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn(
      "c1",
      rawTurn(1, "first", { sources: ["M1"] })
    )
    await fixture.store.appendTurn("c1", rawTurn(2, "second"))
    expect(fixture.store.getTurns("c1")).toEqual([
      rawTurn(1, "first", { sources: ["M1"] }),
      rawTurn(2, "second"),
    ])
    expect(fixture.store.getTurns("nope")).toEqual([])
  })

  it("keeps the route of an assistant turn and leaves a turn without one bare", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn("c1", rawTurn(1, "hi"))
    await fixture.store.appendTurn(
      "c1",
      rawTurn(2, "Hello.", { route: "chat" })
    )
    await fixture.store.appendTurn("c1", rawTurn(3, "any invoices?"))
    await fixture.store.appendTurn(
      "c1",
      rawTurn(4, "Two.", { route: "search" })
    )
    expect(fixture.store.getTurns("c1").map((t) => t.route)).toEqual([
      undefined,
      "chat",
      undefined,
      "search",
    ])
  })

  it("keeps who outside eido was sent items for a turn, and drops what it cannot read", async () => {
    fixture = storeFixture()
    const readBy = { party: "openai", model: "example-model", items: 3 }
    const alsoAsked = [{ party: "apple", items: 2 }]
    const turns = [
      rawTurn(1, "any invoices?"),
      rawTurn(2, "Two.", { readBy, alsoAsked }),
      rawTurn(3, "Three.", { alsoAsked }),
    ]
    for (const turn of turns) await fixture.store.appendTurn("c1", turn)
    expect(fixture.store.getTurns("c1")).toEqual(turns)

    fixture.db
      .prepare(
        `INSERT INTO conversation_turns (id, conversation_id, seq, role, text, at, sources_json, read_by_json, also_asked_json)
         VALUES ('odd', 'c1', 3, 'assistant', 'Odd.', '2030-01-01T00:00:00Z', '[]', '{"party":""}', '[{"party":"apple","items":2},4]')`
      )
      .run()
    const odd = fixture.store.getTurns("c1").at(-1)
    expect(odd).not.toHaveProperty("readBy")
    expect(odd?.alsoAsked).toEqual(alsoAsked)
  })

  it("loads a turn stored before routes existed, with no route", () => {
    fixture = storeFixture()
    fixture.db
      .prepare(
        "INSERT INTO conversations (id, created_at, last_activity_at) VALUES ('old', '2025-10-01T00:00:00Z', '2025-10-01T00:00:00Z')"
      )
      .run()
    fixture.db
      .prepare(
        "INSERT INTO conversation_turns (id, conversation_id, seq, role, text, at, sources_json) VALUES ('o1', 'old', 0, 'assistant', 'An old reply.', '2025-10-01T00:00:00Z', '[]')"
      )
      .run()
    expect(fixture.store.getTurns("old")).toEqual([
      {
        id: "o1",
        role: "assistant",
        text: "An old reply.",
        at: "2025-10-01T00:00:00Z",
        sources: [],
      },
    ])
  })

  it("the table refuses a route that is not one of Ask's four", () => {
    fixture = storeFixture()
    fixture.db
      .prepare(
        "INSERT INTO conversations (id, created_at, last_activity_at) VALUES ('c1', '2025-10-01T00:00:00Z', '2025-10-01T00:00:00Z')"
      )
      .run()
    expect(() =>
      fixture.db
        .prepare(
          "INSERT INTO conversation_turns (id, conversation_id, seq, role, text, at, sources_json, route) VALUES ('t1', 'c1', 0, 'assistant', 'x', '2025-10-01T00:00:00Z', '[]', 'teleport')"
        )
        .run()
    ).toThrow(/CHECK/)
  })

  it("keeps the last leanings reset, replacing the one before, and refuses a bad date", async () => {
    fixture = storeFixture()
    const { store } = fixture
    expect(store.leaningsResetAt()).toBeUndefined()
    await store.resetLeanings("2025-10-01T00:00:00Z")
    await store.resetLeanings("2025-10-05T00:00:00Z")
    expect(store.leaningsResetAt()).toBe("2025-10-05T00:00:00Z")
    await expect(store.resetLeanings("yesterday")).rejects.toThrow(RangeError)
    expect(store.leaningsResetAt()).toBe("2025-10-05T00:00:00Z")
  })

  it("lists assistant turns after a cut-off, apart from the owner's", async () => {
    fixture = storeFixture()
    const { store } = fixture
    await store.appendTurn("c1", rawTurn(1, "question"))
    await store.appendTurn("c1", rawTurn(2, "old answer"))
    await store.appendTurn("c1", rawTurn(4, "new answer"))
    const turns = store.assistantTurnsSince("2025-10-12T09:00:00Z")
    expect(turns.map((t) => t.text)).toEqual(["new answer"])
    expect(() => store.assistantTurnsSince("later")).toThrow(RangeError)
  })

  it("rejects a turn whose timestamp is not a date", async () => {
    fixture = storeFixture()
    await expect(
      fixture.store.appendTurn("c1", rawTurn(1, "x", { at: "yesterday" }))
    ).rejects.toThrow("ISO 8601")
    expect(fixture.store.getTurns("c1")).toEqual([])
  })

  it("rejects a repeated turn id and leaves the first untouched", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn("c1", rawTurn(1, "original"))
    await expect(
      fixture.store.appendTurn("c1", rawTurn(1, "replacement"))
    ).rejects.toThrow()
    expect(fixture.store.getTurns("c1").map((t) => t.text)).toEqual([
      "original",
    ])
  })

  it("cannot edit or delete a raw turn, or change or delete a conversation", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn("c1", rawTurn(1, "keep me"))
    const { db } = fixture
    expect(() => db.exec("UPDATE conversation_turns SET text = 'x'")).toThrow(
      "immutable"
    )
    expect(() => db.exec("DELETE FROM conversation_turns")).toThrow("immutable")
    expect(() => db.exec("DELETE FROM conversations")).toThrow("immutable")
    expect(() => db.exec("UPDATE conversations SET created_at = 'x'")).toThrow(
      "immutable"
    )
    expect(() => db.exec("UPDATE conversations SET id = 'x'")).toThrow(
      "immutable"
    )
    expect(() =>
      db.exec("UPDATE conversation_turns SET role = 'user'")
    ).toThrow("immutable")
    expect(fixture.store.getTurns("c1").map((t) => t.text)).toEqual(["keep me"])
  })

  it("refuses a summary role at the table", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn("c1", rawTurn(1, "x"))
    expect(() =>
      fixture.db.exec(
        "INSERT INTO conversation_turns VALUES ('s', 'c1', 9, 'summary', 't', '2025-10-10T00:00:00Z', '[]')"
      )
    ).toThrow()
  })

  it("moves last activity forward with each turn but never created_at", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn("c1", rawTurn(1, "a"))
    fixture.clock.now = new Date("2025-10-20T12:00:00Z")
    await fixture.store.appendTurn("c1", rawTurn(2, "b"))
    expect(
      fixture.db.prepare("SELECT * FROM conversations").get()
    ).toMatchObject({
      created_at: "2025-10-20T10:00:00.000Z",
      last_activity_at: "2025-10-20T12:00:00.000Z",
    })
  })
})

describe("searchConversations", () => {
  it("finds a unique word in the right conversation and turn", async () => {
    await seed()
    expect(fixture.store.searchConversations("zebrafish")).toMatchObject([
      { conversationId: "c1", turnId: "t1", kind: "raw" },
    ])
    expect(fixture.store.searchConversations("zebrafish")[0]?.snippet).toBe(
      "Please review the \uE000zebrafish\uE001 lease renewal."
    )
  })

  it("matches a quoted phrase only as consecutive words", async () => {
    await seed()
    const hits = fixture.store.searchConversations('"roof repair"')
    expect(hits.map((h) => [h.conversationId, h.turnId])).toEqual([
      ["c1", "t2"],
    ])
    // Without quotes both words match anywhere, so the other turn qualifies too.
    expect(
      fixture.store
        .searchConversations("roof repair")
        .map((h) => h.turnId)
        .sort()
    ).toEqual(["t2", "t3"])
  })

  it("matches a prefix term and not a longer unrelated word", async () => {
    await seed()
    expect(
      fixture.store
        .searchConversations("renew*")
        .map((h) => h.turnId)
        .sort()
    ).toEqual(["t1", "t2"])
    expect(fixture.store.searchConversations("renew")).toEqual([])
  })

  it("finds one-letter typos after exact matches", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn("c1", rawTurn(1, "A zebrafish was spotted."))
    await fixture.store.appendTurn("c2", rawTurn(2, "A zebragish was spotted."))

    expect(
      fixture.store.searchConversations("zebragish").map((hit) => hit.turnId)
    ).toEqual(["t2", "t1"])
  })

  it("finds one-letter typos in short words", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn("c1", rawTurn(1, "The cat is here."))

    expect(
      fixture.store.searchConversations("hat").map((hit) => hit.turnId)
    ).toEqual(["t1"])
  })

  it("matches a sound-alike name", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn(
      "c1",
      rawTurn(1, "Please ask Steven to call.")
    )

    expect(
      fixture.store.searchConversations("Stephen").map((hit) => hit.turnId)
    ).toEqual(["t1"])
  })

  it("does not expand typos or sound-alike terms inside quoted phrases", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn(
      "c1",
      rawTurn(1, "A zebrafish swam past Steven.")
    )

    expect(fixture.store.searchConversations('"zebragish"')).toEqual([])
    expect(fixture.store.searchConversations('"Stephen"')).toEqual([])
  })

  it("ranks the best match first", async () => {
    await seed()
    const hits = fixture.store.searchConversations("lease")
    // t5 is nothing but the word; t4 buries one mention in a long turn.
    expect(hits[0]?.turnId).toBe("t5")
    expect(hits[hits.length - 1]?.turnId).toBe("t4")
    const scores = hits.map((h) => h.score)
    expect(scores).toEqual([...scores].sort((a, b) => b - a))
  })

  it("honours the limit and ignores queries with no word", async () => {
    await seed()
    expect(
      fixture.store.searchConversations("lease", { limit: 1 })
    ).toHaveLength(1)
    expect(fixture.store.searchConversations('  "" * ')).toEqual([])
  })

  it("indexes each paragraph of a long turn and maps hits back to the turn", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn(
      "c1",
      rawTurn(1, "Opening paragraph.\n\nThe quokka paragraph.\n\nClosing.")
    )
    expect(fixture.store.searchConversations("quokka")).toMatchObject([
      { turnId: "t1", snippet: "The \uE000quokka\uE001 paragraph." },
    ])
  })

  it("indexes a turn that is only whitespace as one passage without failing", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn("c1", rawTurn(1, "   "))
    expect(fixture.store.getTurns("c1")).toHaveLength(1)
  })

  it("still finds the same words after the conversation has been compacted", async () => {
    await seed()
    const before = fixture.store.searchConversations("zebrafish")
    const turns = fixture.store.getTurns("c1")
    const model = summarizingModel("S")
    const result = await compactConversation(
      [...turns, rawTurn(9, words(40))],
      { thresholdTokens: 30, keepRecentTokens: 5 },
      { timezone: "Etc/UTC", queue: model.queue }
    )
    expect(result.compacted).toBe(true)
    expect(fixture.store.searchConversations("zebrafish")).toEqual(before)
    expect(fixture.store.searchConversations('"roof repair"')).toHaveLength(1)
    expect(fixture.store.getTurns("c1")).toEqual(turns)
  })
})

describe("the index is rebuildable", () => {
  const queries = ["lease", "zebrafish", '"roof repair"', "renew*"]
  const answers = (f: StoreFixture): unknown[] =>
    queries.map((q) => f.store.searchConversations(q))

  it("rebuilds from the raw tables after the index file is deleted, with identical results", async () => {
    await seed()
    const expected = answers(fixture)
    const { dir, indexPath } = fixture
    fixture.db.close()
    fixture.index.close()
    rmSync(indexPath)
    fixture = storeFixture(dir, fixture.clock)
    expect(answers(fixture)).toEqual(expected)
    expect(expected[0]).toHaveLength(3)
  })

  it("rebuilds when the index version differs", async () => {
    await seed()
    const expected = answers(fixture)
    fixture.index.exec("DELETE FROM passages")
    fixture.index.exec("UPDATE index_meta SET value = '0'")
    fixture = fixture.reopen()
    expect(answers(fixture)).toEqual(expected)
    expect(
      fixture.index.prepare("SELECT value FROM index_meta").get()?.["value"]
    ).toBe("1")
  })

  it("rebuilds when the index does not cover every turn", async () => {
    await seed()
    const expected = answers(fixture)
    fixture.index.exec("DELETE FROM passages WHERE turn_id = 't1'")
    fixture = fixture.reopen()
    expect(answers(fixture)).toEqual(expected)
  })

  it("leaves a current index alone on restart", async () => {
    await seed()
    fixture.index.exec("UPDATE passages SET text = 'marker passage'")
    fixture = fixture.reopen()
    expect(fixture.store.searchConversations("marker")).toHaveLength(5)
  })
})

describe("source tags", () => {
  it("assigns each source once and a new tag to each new source", async () => {
    fixture = storeFixture()
    const { store } = fixture
    await store.appendTurn("c1", rawTurn(1, "x"))
    expect(await store.allocateSourceTag("c1", "gmail:abc")).toBe("M1")
    expect(await store.allocateSourceTag("c1", "gmail:def")).toBe("M2")
    expect(await store.allocateSourceTag("c1", "gmail:abc")).toBe("M1")
    expect(store.sourceTags("c1")).toEqual([
      { tag: "M1", sourceRef: "gmail:abc" },
      { tag: "M2", sourceRef: "gmail:def" },
    ])
  })

  it("numbers tags per conversation", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn("c1", rawTurn(1, "x"))
    await fixture.store.appendTurn("c2", rawTurn(2, "y"))
    await fixture.store.allocateSourceTag("c1", "a")
    expect(await fixture.store.allocateSourceTag("c2", "b")).toBe("M1")
    expect(fixture.store.resolveSourceTag("c2", "M1")).toBe("b")
    expect(fixture.store.resolveSourceTag("c1", "M1")).toBe("a")
  })

  it("keeps a tag on the same source after compaction, digest and restart, and never reuses it", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn("c1", rawTurn(1, words(20)))
    await fixture.store.appendTurn("c1", rawTurn(2, words(20)))
    const tag = await fixture.store.allocateSourceTag("c1", "doc:lease")
    await fixture.store.allocateSourceTag("c1", "doc:other")

    await compactConversation(
      fixture.store.getTurns("c1"),
      { thresholdTokens: 10, keepRecentTokens: 20 },
      { timezone: "Etc/UTC", queue: summarizingModel("S").queue }
    )
    await fixture.store.putDigest(
      "c1",
      "digest",
      fixture.store.fingerprint("c1") ?? "",
      "2025-10-20T11:00:00Z",
      { summary: "digest", coveredTurns: 2 }
    )
    fixture = fixture.reopen()

    expect(fixture.store.resolveSourceTag("c1", tag)).toBe("doc:lease")
    expect(await fixture.store.allocateSourceTag("c1", "doc:lease")).toBe(tag)
    expect(await fixture.store.allocateSourceTag("c1", "doc:new")).toBe("M3")
    expect(fixture.store.resolveSourceTag("c1", "M9")).toBeUndefined()
  })

  it("cannot reassign, reuse or delete a tag at the table", async () => {
    fixture = storeFixture()
    await fixture.store.appendTurn("c1", rawTurn(1, "x"))
    await fixture.store.allocateSourceTag("c1", "a")
    expect(() =>
      fixture.db.exec("UPDATE conversation_source_tags SET source_ref = 'z'")
    ).toThrow("never reassigned")
    expect(() =>
      fixture.db.exec("DELETE FROM conversation_source_tags")
    ).toThrow("never reused")
    expect(() =>
      fixture.db.exec(
        "INSERT INTO conversation_source_tags VALUES ('c1', 'M2', 'a')"
      )
    ).toThrow()
  })
})

describe("createConversation", () => {
  it("stores a bound, titled conversation that keeps its binding across turns and restarts", async () => {
    fixture = storeFixture()
    fixture.db
      .prepare(
        "INSERT INTO collections (id, name, created_at) VALUES (?, ?, ?)"
      )
      .run("col-1", "Lease", "2025-10-01T00:00:00.000Z")
    const created = await fixture.store.createConversation({
      collectionId: "col-1",
      title: "Lease questions",
    })
    expect(created).toEqual({
      id: created.id,
      createdAt: "2025-10-20T10:00:00.000Z",
      lastActivityAt: "2025-10-20T10:00:00.000Z",
      collectionId: "col-1",
      title: "Lease questions",
    })
    fixture.clock.now = new Date("2025-10-20T11:00:00Z")
    await fixture.store.appendTurn(created.id, rawTurn(1, "When is rent due?"))
    fixture = fixture.reopen()
    expect(fixture.store.getConversation(created.id)).toEqual({
      id: created.id,
      createdAt: "2025-10-20T10:00:00.000Z",
      lastActivityAt: "2025-10-20T11:00:00.000Z",
      collectionId: "col-1",
      title: "Lease questions",
    })
  })

  it("gives each new conversation its own id, unbound and untitled by default", async () => {
    fixture = storeFixture()
    const a = await fixture.store.createConversation({})
    const b = await fixture.store.createConversation({})
    expect(a.id).not.toBe(b.id)
    expect(fixture.store.getConversation(a.id)).toMatchObject({
      collectionId: null,
      title: null,
    })
  })

  it("knows no conversation that was never created or written to", async () => {
    fixture = storeFixture()
    expect(fixture.store.getConversation("ask")).toBeUndefined()
    await fixture.store.appendTurn("ask", rawTurn(1, "hello"))
    expect(fixture.store.getConversation("ask")).toMatchObject({
      id: "ask",
      collectionId: null,
    })
  })
})
