import type { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  MIRA,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { markSentComplete, recordSentMail } from "../connectors/mail/sent"
import { mail, sha } from "../context/context.test-support"
import type { MailSpec } from "../context/context.test-support"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import {
  cachedText,
  fakeModel,
  layer,
  line,
  nothingUnasked,
  personGroup,
  senderGroup,
  topicGroup,
} from "./access.test-support"
import type { FakeModel } from "./access.test-support"
import { ITEMS_PER_RUN, createAhead } from "./ahead"
import type { Ahead } from "./ahead"
import { SENSITIVE_TOPIC } from "./topics"
import { createUnitReader } from "./units"

const NOW = Date.parse("2030-01-10T12:00:00.000Z")
let db: DatabaseSync
let entityId: string
const open: Ahead[] = []

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((ahead) => ahead.stop()))
})

const letters = (...specs: (Partial<MailSpec> & { id: string })[]): string[] =>
  addDocs(
    db,
    specs.map((spec, i) => ({
      ...mail({
        date: new Date(NOW - (i + 1) * 60_000).toISOString(),
        body: `The inspection of plot ${spec.id} is booked.`,
        ...spec,
      }),
      entityId,
    }))
  )

function setUp(model: FakeModel | undefined, clock = { now: NOW }) {
  const logged: [string, Record<string, string>][] = []
  /** Each run asks once which model there is. */
  const runs = { started: 0 }
  const reader = createUnitReader(db, () => new Set(), nothingUnasked)
  const ahead = createAhead({
    db,
    reader,
    ...(model === undefined
      ? {}
      : {
          model: () => {
            runs.started += 1
            return Promise.resolve(model)
          },
        }),
    log: (event, fields) => logged.push([event, fields]),
    now: () => clock.now,
  })
  open.push(ahead)
  return { ahead, reader, logged, clock, runs }
}

/** Until the run that is going on has nothing left to ask. */
async function settled(model: FakeModel): Promise<void> {
  for (let quiet = 0, calls = -1; quiet < 30;) {
    await new Promise((resolve) => setImmediate(resolve))
    quiet = calls === model.requests.length ? quiet + 1 : 0
    calls = model.requests.length
  }
}

const open45 = layer([line("area:email", 45, ["sensitive"])])

describe("createAhead", () => {
  it("judges and sums up what the rules open, in the background lane", async () => {
    letters({ id: "a" })
    const model = fakeModel()
    const { ahead, logged, runs } = setUp(model)
    const lanes: string[] = []
    const inner = model.queue
    model.queue = {
      run: (lane, job, opts) => {
        lanes.push(lane)
        return inner.run(lane, job, opts)
      },
      runBatched: (items, plan, job, opts) =>
        inner.runBatched(items, plan, job, opts),
      get pending() {
        return inner.pending
      },
    }
    ahead.learn({ layers: [open45] })
    await settled(model)
    expect(model.judged()).toBe(1)
    expect(model.summarized()).toBe(1)
    expect(new Set(lanes)).toEqual(new Set(["background"]))
    expect(logged).toEqual([["access_prepared", { items: "1" }]])
    // Nothing is left to do, so nothing is asked again.
    ahead.schedule()
    await settled(model)
    expect(model.requests).toHaveLength(2)
    expect(logged).toHaveLength(1)
    // Every poll carries the rules, and only other ones start a run.
    expect(runs.started).toBe(2)
    ahead.learn({ layers: [open45] })
    await settled(model)
    expect(runs.started).toBe(2)
  })

  it("holds everything closed, and does nothing, before any rules came", async () => {
    const [id = ""] = letters({ id: "a" })
    const { ahead, reader, runs } = setUp(fakeModel())
    const unit = reader.ofDocument(id)
    if (unit === undefined) throw new Error("expected the mail")
    ahead.schedule()
    await new Promise((resolve) => setImmediate(resolve))
    expect(runs.started).toBe(0)
    expect([ahead.opensArea("email"), ahead.worthJudging(unit)]).toEqual([
      false,
      false,
    ])
    ahead.learn({ layers: [open45] })
    expect([ahead.opensArea("email"), ahead.worthJudging(unit)]).toEqual([
      true,
      true,
    ])
    expect(ahead.opensArea("texts")).toBe(false)
  })

  it("asks the model nothing about items the rules open to nobody", async () => {
    letters({ id: "a" }, { id: "b", from: "Cleo Varn" })
    const model = fakeModel()
    const { ahead } = setUp(model)
    ahead.learn({ layers: [layer([], [], 0)] })
    await settled(model)
    expect(model.requests).toEqual([])
    // A line about one person opens that person's mail and no other.
    ahead.learn({
      layers: [
        layer(
          [line("group:cleo", 45, ["sensitive"])],
          [personGroup("cleo", ["cleo.varn@example.invalid"])]
        ),
      ],
    })
    await settled(model)
    expect(model.prompts).toHaveLength(2)
    expect(model.prompts.every((prompt) => prompt.includes("plot b"))).toBe(
      true
    )
  })

  it("prepares a mail once the owner has written to its sender", async () => {
    const [first = ""] = letters({ id: "a" })
    db.prepare(
      "INSERT INTO mail_message_facts (sha256, list_unsubscribe) VALUES (?, 0)"
    ).run(first)
    const model = fakeModel()
    const { ahead } = setUp(model)
    const rules = layer(
      [line("group:written", 45, ["sensitive"])],
      [senderGroup("written", ["written"])]
    )
    ahead.learn({ layers: [rules] })
    await settled(model)
    expect(model.requests).toEqual([])
    const [answer = ""] = letters({
      id: "s",
      from: "Bram Oster",
      to: ["Ada Quill"],
      body: "Yes, please.",
    })
    db.prepare(
      "INSERT INTO mail_message_facts (sha256, list_unsubscribe) VALUES (?, 0)"
    ).run(answer)
    recordSentMail(db, [answer])
    ahead.schedule()
    await settled(model)
    expect([model.judged(), model.summarized()]).toEqual([1, 1])
    expect(model.prompts.every((prompt) => prompt.includes("plot a"))).toBe(
      true
    )
  })

  it("prepares what was held back until sent mail was read through", async () => {
    const [id = ""] = letters({ id: "a" })
    db.prepare(
      "INSERT INTO mail_message_facts (sha256, list_unsubscribe) VALUES (?, 0)"
    ).run(id)
    const model = fakeModel()
    const { ahead } = setUp(model)
    ahead.learn({
      layers: [
        layer(
          [line("area:email", 45, ["sensitive"]), line("group:bulk", 0)],
          [senderGroup("bulk", ["bulk"])]
        ),
      ],
    })
    await settled(model)
    expect(model.requests).toEqual([])
    markSentComplete(db, "gmail")
    ahead.schedule()
    await settled(model)
    expect(model.summarized()).toBe(1)
  })

  it("does not sum up what the rules give word for word, or only count", async () => {
    letters({ id: "a" })
    const model = fakeModel()
    const { ahead } = setUp(model)
    ahead.learn({ layers: [layer([line("area:email", 10)])] })
    await settled(model)
    ahead.learn({ layers: [layer([line("area:email", 100)])] })
    await settled(model)
    expect(model.requests).toEqual([])
  })

  it("does not sum up a sensitive item for a reader it is hidden from", async () => {
    letters({ id: "a" })
    const model = fakeModel({ topic: () => 0.9 })
    const { ahead } = setUp(model)
    ahead.learn({ layers: [open45] })
    await settled(model)
    expect([model.judged(), model.summarized()]).toEqual([1, 0])
  })

  it("judges again when a topic is described another way, and forgets the old judgement", async () => {
    letters({ id: "a" })
    const model = fakeModel()
    const { ahead } = setUp(model)
    const rules = (about: string) => [
      layer(
        [line("group:garden", 100)],
        [topicGroup("garden", "Garden", ["email"], about)]
      ),
    ]
    ahead.learn({ layers: rules("the community garden") })
    await settled(model)
    expect(model.judged()).toBe(1)
    ahead.learn({ layers: rules("renting a plot") })
    await settled(model)
    expect(model.judged()).toBe(2)
    expect(
      db.prepare("SELECT count(*) AS n FROM access_topics").get()?.["n"]
    ).toBe(1)
  })

  it("stops after a few items, so the rest waits for the next run", async () => {
    letters(
      ...Array.from({ length: ITEMS_PER_RUN + 5 }, (_, i) => ({
        id: `m${String(i)}`,
      }))
    )
    const model = fakeModel()
    const { ahead } = setUp(model)
    ahead.learn({ layers: [open45] })
    await settled(model)
    expect(model.judged()).toBe(ITEMS_PER_RUN)
    ahead.schedule()
    await settled(model)
    expect(model.judged()).toBe(ITEMS_PER_RUN + 5)
  })

  it("does first what somebody asked for, though no rule names it", async () => {
    const [, old = ""] = letters(
      { id: "a" },
      { id: "old", date: "2029-06-01T08:00:00.000Z" }
    )
    const model = fakeModel()
    const { ahead, reader, logged } = setUp(model)
    const unit = reader.ofDocument(old)
    if (unit === undefined) throw new Error("expected the old mail")
    ahead.want(unit, [SENSITIVE_TOPIC])
    ahead.want(unit, [], { length: 80, hide: [] })
    ahead.want(unit, [], { length: 120, hide: [] })
    await settled(model)
    expect(model.prompts).toHaveLength(3)
    expect(model.prompts.every((prompt) => prompt.includes("plot old"))).toBe(
      true
    )
    expect(cachedText(db)).toMatch(/"cap":80[^]*"cap":120/)
    expect(logged).toEqual([["access_prepared", { items: "1" }]])
  })

  it("invariant: writes one summary for each set of kinds hidden from someone, and never one of them for another", async () => {
    letters({ id: "a", body: "The inspection costs $1,200 on Tuesday." })
    const model = fakeModel({ summary: (item) => item.slice(-60) })
    const { ahead } = setUp(model)
    const rules = layer([
      line("area:email", 45, ["amounts"]),
      line("area:email", 45, ["when"], "other"),
    ])
    ahead.learn({ layers: [rules] })
    await settled(model)
    const kept = db
      .prepare("SELECT hide, text FROM access_summaries ORDER BY hide")
      .all()
    expect(kept.map((row) => row["hide"])).toEqual(["amounts", "when"])
    expect(kept[0]?.["text"]).not.toContain("1,200")
    expect(kept[0]?.["text"]).toContain("Tuesday")
    expect(kept[1]?.["text"]).toContain("1,200")
    expect(kept[1]?.["text"]).not.toContain("Tuesday")
  })

  it("writes a summary again when the owner's words for private subjects change what is hidden", async () => {
    letters({ id: "a", body: "Lunch is at noon. The regatta is off." })
    const model = fakeModel()
    const { ahead } = setUp(model)
    const layers = [layer([line("area:email", 45, ["sensitive"])])]
    const terms = (word: string) => [{ subject: "private", words: [word] }]
    ahead.learn({ layers, terms: terms("biopsy") })
    await settled(model)
    ahead.learn({ layers, terms: terms("regatta") })
    await settled(model)
    expect(model.summarized()).toBe(2)
    expect(model.prompts.at(-1)).not.toContain("regatta")
  })

  it("goes back to an item that was ready when somebody asks for more of it", async () => {
    const [id = ""] = letters({ id: "a" })
    const model = fakeModel()
    const { ahead, reader } = setUp(model)
    ahead.learn({ layers: [open45] })
    await settled(model)
    const unit = reader.ofDocument(id)
    if (unit === undefined) throw new Error("expected the mail")
    ahead.want(unit, [], { length: 270, hide: [] })
    await settled(model)
    expect(cachedText(db)).toContain('"cap":270')
  })

  it("keeps to its share of the model while people wait for many items", async () => {
    const wait = (count: number) => {
      const ids = letters(
        ...Array.from({ length: count }, (_, i) => ({ id: `w${String(i)}` }))
      )
      const { ahead, reader, logged } = setUp(fakeModel())
      for (const id of ids) {
        const unit = reader.ofDocument(id)
        if (unit !== undefined) ahead.want(unit, [SENSITIVE_TOPIC])
      }
      return { ahead, logged }
    }
    const { ahead, logged } = wait(205)
    await vi.waitFor(() => expect(logged).toHaveLength(10))
    // 20 at a time, and no more than 200 are kept waiting.
    expect(new Set(logged.map(([, { items }]) => items))).toEqual(
      new Set([String(ITEMS_PER_RUN)])
    )
    await ahead.stop()
    expect(
      db.prepare("SELECT count(*) AS n FROM access_items").get()?.["n"]
    ).toBe(200)
  })

  it("does no item of its own once those people wait for took the whole run", async () => {
    const ids = letters(
      ...Array.from({ length: ITEMS_PER_RUN + 1 }, (_, i) => ({
        id: `m${String(i)}`,
      }))
    )
    const model = fakeModel()
    const { ahead, reader, logged } = setUp(model)
    ahead.learn({ layers: [open45] })
    for (const id of ids.slice(1)) {
      const unit = reader.ofDocument(id)
      if (unit !== undefined) ahead.want(unit, [SENSITIVE_TOPIC])
    }
    // The run the rules started takes what is wanted, and the last item waits for the next one.
    await settled(model)
    expect(logged.map(([, { items }]) => items)).toEqual([
      String(ITEMS_PER_RUN),
      "1",
    ])
  })

  it("has nothing to sum up in an empty mail", async () => {
    letters({ id: "a", body: "" })
    const model = fakeModel()
    const { ahead, logged, clock } = setUp(model)
    ahead.learn({ layers: [open45] })
    await settled(model)
    clock.now += 31 * 60_000
    ahead.schedule()
    await settled(model)
    expect([model.judged(), model.summarized()]).toEqual([1, 0])
    expect(logged).toHaveLength(1)
  })

  it("comes back for the one summary of two that the model did not give", async () => {
    letters({ id: "a", body: "The inspection is booked. ".repeat(40) })
    let silent = true
    const model = fakeModel({
      reply: (_, prompt) =>
        silent && prompt.includes("at most 270 characters") ? "no" : undefined,
    })
    const { ahead, clock } = setUp(model)
    ahead.learn({
      layers: [
        layer([line("area:email", 45), line("area:email", 80, [], "other")]),
      ],
    })
    await settled(model)
    expect(cachedText(db)).not.toContain('"cap":270')
    expect(cachedText(db)).toContain('"cap":600')
    silent = false
    clock.now += 31 * 60_000
    ahead.schedule()
    await settled(model)
    expect(cachedText(db)).toContain('"cap":270')
  })

  it("ends quietly when core stops, and starts nothing after that", async () => {
    letters({ id: "a" }, { id: "b" })
    const model = fakeModel({
      before: (_, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () =>
            reject(new Error("given up"))
          )
        }),
    })
    const { ahead, logged, runs } = setUp(model)
    ahead.learn({ layers: [open45] })
    await settled(model)
    await ahead.stop()
    ahead.schedule()
    await settled(model)
    expect([runs.started, model.requests.length]).toEqual([1, 1])
    expect(logged).toEqual([])
  })

  it("leaves an item alone for a while after the model gave nothing to use", async () => {
    letters({ id: "a" })
    const model = fakeModel({ reply: () => "I cannot do that" })
    const { ahead, clock } = setUp(model)
    ahead.learn({ layers: [open45] })
    await settled(model)
    const first = model.requests.length
    ahead.schedule()
    await settled(model)
    expect(model.requests).toHaveLength(first)
    clock.now += 31 * 60_000
    ahead.schedule()
    await settled(model)
    const second = model.requests.length
    expect(second).toBeGreaterThan(first)
    // Twice as long after the second time.
    clock.now += 31 * 60_000
    ahead.schedule()
    await settled(model)
    expect(model.requests).toHaveLength(second)
    clock.now += 31 * 60_000
    ahead.schedule()
    await settled(model)
    expect(model.requests.length).toBeGreaterThan(second)
  })

  it("logs that the model is away in fixed words, and tries again", async () => {
    letters({ id: "a", body: "The biopsy is back. Bring gloves." })
    let away = true
    const model = fakeModel({
      before: () => {
        if (away) throw new Error("model server unreachable")
      },
    })
    const { ahead, logged } = setUp(model)
    ahead.learn({ layers: [open45] })
    await settled(model)
    expect(logged).toEqual([
      ["access_preparation_failed", { reason: "model server unreachable" }],
    ])
    away = false
    ahead.schedule()
    await settled(model)
    expect(model.summarized()).toBe(1)
  })

  it("does nothing without a model", async () => {
    letters({ id: "a" })
    const { ahead, logged } = setUp(undefined)
    ahead.learn({ layers: [open45] })
    ahead.schedule()
    await new Promise((resolve) => setImmediate(resolve))
    expect(logged).toEqual([])
  })

  it("takes the gate's words for sensitive subjects once it has said them", () => {
    const { ahead } = setUp(undefined)
    expect(ahead.terms()["health"]).toContain("biopsy")
    ahead.learn({
      layers: [open45],
      terms: [{ subject: "health", words: ["migraine"] }],
    })
    expect(ahead.terms()).toEqual({ health: ["migraine"] })
  })

  it("invariant: a text that was unsent while the model read it leaves no summary", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-10T09:00:00.000Z", "The biopsy is back"),
    ])
    const model = fakeModel({
      summary: () => "A biopsy came back.",
      before: async (request) => {
        if (request.kind === "digest.summarize")
          await syncTexts(db, entityId, [
            text("t1", "2030-01-10T09:00:00.000Z", { kind: "unsent" }),
          ])
      },
    })
    const { ahead } = setUp(model)
    ahead.learn({ layers: [layer([line("area:texts", 45)])] })
    await settled(model)
    expect(model.summarized()).toBe(1)
    expect(cachedText(db)).not.toContain("biopsy")
  })

  it("invariant: unsending a text removes the summary made from it", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-10T09:00:00.000Z", "The biopsy is back"),
    ])
    const model = fakeModel({ summary: () => `From ${MIRA}: a biopsy.` })
    const { ahead } = setUp(model)
    ahead.learn({ layers: [layer([line("area:texts", 45)])] })
    await settled(model)
    expect(cachedText(db)).toContain("biopsy")
    await syncTexts(db, entityId, [
      text("t1", "2030-01-10T09:00:00.000Z", { kind: "unsent" }),
    ])
    expect(cachedText(db)).not.toContain("biopsy")
  })
})

describe("the caches", () => {
  it("drop what was made of a file that is gone from its folder", async () => {
    const id = sha("file")
    addDocs(db, [
      {
        sha256: id,
        source: "files",
        sourceRef: "notes/a.md",
        mime: "text/markdown",
        entityId,
        title: "a.md",
        body: "The inspection is booked.",
        occurredAt: "2030-01-09T08:00:00.000Z",
      },
    ])
    const head = (sha256: string | null) =>
      db
        .prepare(
          `INSERT INTO document_heads (source, source_ref, sha256, updated_at) VALUES ('files', 'notes/a.md', ?, 'now')
           ON CONFLICT (source, source_ref) DO UPDATE SET sha256 = excluded.sha256`
        )
        .run(sha256)
    head(id)
    const model = fakeModel({ summary: () => "A booked inspection." })
    const { ahead } = setUp(model)
    ahead.learn({ layers: [layer([line("area:docs", 45)])] })
    await settled(model)
    expect(cachedText(db)).toContain("A booked inspection.")
    head(null)
    ahead.schedule()
    await settled(model)
    expect(cachedText(db)).not.toContain("A booked inspection.")
  })
})
