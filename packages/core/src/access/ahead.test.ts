import type { DatabaseSync } from "node:sqlite"
import { ACCESS_HIDES } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  MIRA,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { markSentComplete, recordSentMail } from "../connectors/mail/sent"
import { attachment, mail, sha } from "../context/context.test-support"
import type { MailSpec } from "../context/context.test-support"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { createMemoryStore } from "../memory/store"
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
  for (let quiet = 0, calls = -1; quiet < 300;) {
    await new Promise((resolve) => setImmediate(resolve))
    quiet = calls === model.requests.length ? quiet + 1 : 0
    calls = model.requests.length
  }
}

const open45 = layer([line("area:email", 45, ["sensitive"])])
/** Opens mail from someone who never wrote. */
const forNobody = layer(
  [line("area:email", 0), line("group:cleo", 45)],
  [personGroup("cleo", ["cleo@example.com"])]
)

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
    letters({ id: "a" })
    const { ahead, runs } = setUp(fakeModel())
    ahead.schedule()
    await new Promise((resolve) => setImmediate(resolve))
    expect(runs.started).toBe(0)
    expect(ahead.opensArea("email")).toBe(false)
    ahead.learn({ layers: [open45] })
    expect(ahead.opensArea("email")).toBe(true)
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

  it("invariant: sums up no attachment whose mail is private by the owner's words", async () => {
    letters({ id: "a", subject: "Your divorce" }, { id: "b" })
    addDocs(
      db,
      ["a", "b"].map((id) => ({
        ...attachment(`scan-${id}`, id, `The shed of plot ${id} is dry.`),
        entityId,
      }))
    )
    const model = fakeModel()
    const { ahead, reader } = setUp(model)
    for (const id of ["a", "b"]) {
      const scan = reader.ofDocument(sha(`scan-${id}`))
      if (scan === undefined) throw new Error("expected the scan")
      ahead.want(scan, [])
    }
    ahead.learn({ layers: [open45] })
    await settled(model)
    const summed = model.prompts.filter(
      (_, i) => model.requests[i]?.kind === "digest.summarize"
    )
    expect(summed.some((prompt) => prompt.includes("shed of plot b"))).toBe(
      true
    )
    expect(summed.some((prompt) => prompt.includes("shed of plot a"))).toBe(
      false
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

  it("does first what somebody asked for, though it is older than what it prepares", async () => {
    const [, old = ""] = letters(
      { id: "a" },
      { id: "old", from: "Cleo Varn", date: "2029-06-01T08:00:00.000Z" }
    )
    const model = fakeModel()
    const { ahead, reader, logged } = setUp(model)
    const unit = reader.ofDocument(old)
    if (unit === undefined) throw new Error("expected the old mail")
    // Only the old mail is open, so nothing is prepared unasked.
    ahead.learn({
      layers: [
        layer(
          [line("group:cleo", 45)],
          [personGroup("cleo", ["cleo.varn@example.invalid"])]
        ),
      ],
    })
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

  it("invariant: keeps what it writes for an AI model apart from an assistant's, whether or not a password has a name in it", async () => {
    for (const [i, name] of ["marisol", "seabright"].entries()) {
      const threadId = `t${String(i)}`
      letters(
        {
          id: `told-${name}`,
          threadId,
          body: `The wifi password is: correct ${name}!7 battery staple`,
        },
        {
          id: name,
          threadId,
          from: "Marisol Vane",
          body: "Is correct marisol!7 battery staple right?",
        }
      )
    }
    const model = fakeModel({ summary: (item) => item.slice(-60) })
    const { ahead } = setUp(model)
    const hidden = ["people"] as const
    const rules = layer([
      line("area:email", 60, [...hidden]),
      line("area:email", 60, [...hidden], "anthropic"),
    ])
    ahead.learn({ layers: [rules] })
    await settled(model)
    const keptOf = (name: string) =>
      db
        .prepare(
          `SELECT s.hide, s.text FROM access_summaries s
           JOIN access_sources a ON a.item = s.item WHERE a.sha256 = ? ORDER BY s.hide`
        )
        .all(sha(name))
    const right = keptOf("marisol")
    expect(right.map((row) => row["hide"])).toEqual(["people", "people bare"])
    expect(right[1]?.["text"]).not.toMatch(/correct|battery|staple/u)
    // A guess at the name that is wrong leaves the assistant the same.
    expect(keptOf("seabright")[0]).toEqual(right[0])
    // Nothing is left to do for either.
    const asked = model.requests.length
    ahead.schedule()
    await settled(model)
    expect(model.requests).toHaveLength(asked)
  })

  it("writes a summary again when the owner's words for private subjects change what is hidden", async () => {
    letters({ id: "a", body: "Lunch is at noon. The reunion is off." })
    const model = fakeModel()
    const { ahead } = setUp(model)
    const layers = [layer([line("area:email", 45, ["sensitive"])])]
    const terms = (word: string) => [{ subject: "private", words: [word] }]
    ahead.learn({ layers, terms: terms("biopsy") })
    await settled(model)
    ahead.learn({ layers, terms: terms("reunion") })
    await settled(model)
    expect(model.summarized()).toBe(2)
    expect(model.prompts.at(-1)).not.toContain("reunion")
  })

  it("goes back to an item that was ready when somebody asks for more of it", async () => {
    const [id = ""] = letters({ id: "a" })
    const model = fakeModel()
    const { ahead, reader } = setUp(model)
    ahead.learn({ layers: [open45] })
    await settled(model)
    const unit = reader.ofDocument(id)
    if (unit === undefined) throw new Error("expected the mail")
    ahead.want(unit, [], { length: 270, hide: ["sensitive"] })
    await settled(model)
    expect(cachedText(db)).toContain('"cap":270')
  })

  it(
    "keeps to its share of the model while people wait for many items",
    { timeout: 30_000 },
    async () => {
      const wait = (count: number) => {
        const ids = letters(
          ...Array.from({ length: count }, (_, i) => ({ id: `w${String(i)}` }))
        )
        const { ahead, reader, logged } = setUp(fakeModel())
        ahead.learn({ layers: [forNobody] })
        for (const id of ids) {
          const unit = reader.ofDocument(id)
          if (unit !== undefined) ahead.want(unit, [SENSITIVE_TOPIC])
        }
        return { ahead, logged }
      }
      const { ahead, logged } = wait(205)
      await vi.waitFor(() => expect(logged).toHaveLength(10), 20_000)
      // 20 at a time, and no more than 200 are kept waiting.
      expect(new Set(logged.map(([, { items }]) => items))).toEqual(
        new Set([String(ITEMS_PER_RUN)])
      )
      await ahead.stop()
      expect(
        db.prepare("SELECT count(*) AS n FROM access_items").get()?.["n"]
      ).toBe(200)
    }
  )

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
    expect(ahead.words().terms["health"]).toContain("biopsy")
    ahead.learn({
      layers: [open45],
      terms: [{ subject: "health", words: ["migraine"] }],
      patterns: ["\\d{12,}"],
    })
    expect(ahead.words()).toEqual({
      terms: { health: ["migraine"] },
      flags: ["\\d{12,}"],
    })
    // A question carries the rules alone.
    ahead.learn({ layers: [open45] })
    expect(ahead.words().terms).toEqual({ health: ["migraine"] })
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

describe("areas the rules close to everyone", () => {
  it("invariant: are not looked in, and nothing wanted from one is read", async () => {
    const [id = ""] = letters({ id: "a" })
    const model = fakeModel()
    const { ahead, reader } = setUp(model)
    const unit = reader.ofDocument(id)
    if (unit === undefined) throw new Error("expected the mail")
    const read = vi.spyOn(reader, "read")
    const refs = vi.spyOn(reader, "refs")
    ahead.learn({
      layers: [layer([line("area:docs", 45), line("item:email:x", 0)])],
    })
    ahead.want(unit, [SENSITIVE_TOPIC])
    await settled(model)
    expect(read).not.toHaveBeenCalled()
    expect(new Set(refs.mock.calls.map(([{ area }]) => area))).toEqual(
      new Set(["docs"])
    )
    expect(model.requests).toEqual([])
  })
})

describe("an item made to take long", () => {
  /** The longest the event loop was held while `work` ran, and how often it turned. */
  async function heldBy(work: () => Promise<void>) {
    let longest = 0
    let turns = 0
    let last = performance.now()
    let over = false
    const tick = (): void => {
      const at = performance.now()
      longest = Math.max(longest, at - last)
      last = at
      turns += 1
      if (!over) setImmediate(tick)
    }
    tick()
    await work()
    over = true
    return { longest, turns }
  }

  it.each([
    "a",
    "1 ",
    "A ",
    ".",
    "<",
    "\n",
    "\u200b",
    "\ufb01",
    "\u6f22",
    "password: ",
    "code 1 ",
    "https://a",
  ])(
    "invariant: 200 kB of %j hold the event loop for no more than a moment",
    { timeout: 30_000 },
    async (piece) => {
      letters({
        id: "a",
        body: `${piece.repeat(Math.ceil(200_000 / piece.length))} end`,
      })
      const model = fakeModel({
        topic: (topic) => (topic.includes("Garden") ? 0.9 : 0.01),
      })
      const { ahead, logged } = setUp(model)
      const { longest, turns } = await heldBy(async () => {
        ahead.learn({
          layers: [
            layer(
              [
                line("area:email", 45, [...ACCESS_HIDES]),
                line("area:email", 80, ["amounts"], "other"),
                line("group:garden", 60),
              ],
              [topicGroup("garden", "Garden", ["email"])]
            ),
          ],
        })
        await vi.waitFor(() => expect(logged).toHaveLength(1), 20_000)
      })
      expect(logged).toEqual([["access_prepared", { items: "1" }]])
      // Well under a second here; a busy machine may take a few times as long.
      expect(longest).toBeLessThan(5_000)
      // Reading it and writing each summary are apart, so the API answers in between.
      expect(turns).toBeGreaterThan(3)
    }
  )
})

describe("invariant: a summary the rules open to nobody any more", () => {
  const summaries = () =>
    db
      .prepare("SELECT item, cap FROM access_summaries ORDER BY item, cap")
      .all()
      .map(
        ({ item, cap }) => `${String(item).split(":")[0] ?? ""} ${String(cap)}`
      )

  it.each([
    ["with a model", true],
    ["while there is none", false],
  ])("is deleted, and only in that area, %s", async (_, there) => {
    letters({ id: "a", body: "The inspection is booked. ".repeat(20) })
    await syncTexts(db, entityId, [
      text("t1", "2030-01-10T09:00:00.000Z", "Lunch? ".repeat(40)),
    ])
    const model = fakeModel()
    const { ahead } = setUp(model)
    const open = (email: number, texts: number) => ({
      layers: [layer([line("area:email", email), line("area:texts", texts)])],
    })
    ahead.learn(open(45, 45))
    await settled(model)
    await ahead.stop()
    expect(new Set(summaries().map((one) => one.split(" ")[0]))).toEqual(
      new Set(["email", "texts"])
    )
    const next = setUp(there ? model : undefined).ahead
    next.learn(open(25, 45))
    await next.stop()
    expect(new Set(summaries().map((one) => one.split(" ")[0]))).toEqual(
      new Set(["texts"])
    )
    const last = setUp(undefined).ahead
    last.learn(open(25, 20))
    await last.stop()
    expect(summaries()).toEqual([])
  })

  it.each([
    ["with a model", true],
    ["while there is none", false],
  ])("is deleted for a memory too, %s", async (_, there) => {
    const memories = createMemoryStore({ db })
    await memories.save(`I like ${"long walks by the river, ".repeat(9)}`, {
      origin: "list",
    })
    const model = fakeModel()
    const { ahead } = setUp(model)
    const open = (see: number) => ({
      layers: [layer([line("area:memories", see)])],
    })
    ahead.learn(open(45))
    await settled(model)
    ahead.learn(open(45))
    await settled(model)
    await ahead.stop()
    expect(summaries()).not.toEqual([])
    const next = setUp(there ? model : undefined).ahead
    next.learn(open(0))
    await next.stop()
    expect(summaries()).toEqual([])
  })

  it("leaves the line that says what a conversation is about while that much is open", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-10T09:00:00.000Z", "Lunch? ".repeat(40)),
    ])
    const model = fakeModel()
    const { ahead } = setUp(model)
    ahead.learn({
      layers: [
        layer([line("area:texts", 25), line("area:texts", 45, [], "b")]),
      ],
    })
    await settled(model)
    expect(summaries()).toHaveLength(2)
    ahead.learn({ layers: [layer([line("area:texts", 25)])] })
    await settled(model)
    expect(summaries()).toEqual(["texts 60"])
  })
})

describe("invariant: a summary of one item that the rules give to nobody any more", () => {
  const LONG = " The rest of it is about the weather.".repeat(12)
  const kept = () =>
    db
      .prepare("SELECT DISTINCT item FROM access_summaries")
      .all()
      .map(({ item }) => String(item).slice("email:".length))
      .sort()
  const cleo = personGroup("cleo", ["cleo.varn@example.invalid"])
  const garden = topicGroup("garden", "Garden", ["email"])
  const open = line("area:email", 45)
  const [ada, varn] = [sha("a"), sha("c")]

  /** Two mails with a summary each, the one of them older than what is prepared. */
  async function written(model: FakeModel) {
    letters(
      { id: "a", body: `The roof is done.${LONG}` },
      {
        id: "c",
        from: "Cleo Varn",
        subject: "The plot",
        body: `The plot is dug.${LONG}`,
      }
    )
    const { ahead, clock } = setUp(model)
    ahead.learn({ layers: [layer([open])] })
    await settled(model)
    expect(kept()).toEqual([ada, varn].sort())
    clock.now = NOW + 60 * 24 * 60 * 60_000
    return ahead
  }

  it.each([
    ["person", layer([open, line("group:cleo", 20)], [cleo])],
    ["item", layer([open, line(`item:email:${varn}`, 0)])],
    ["topic", layer([open, line("group:garden", 0)], [garden])],
    [
      "subject the owner's words name",
      layer([line("area:email", 45, ["sensitive"])]),
    ],
  ])(
    "is deleted once that %s is closed, and no other is",
    async (what, rules) => {
      const model = fakeModel({
        topic: (line, item) =>
          line.includes("Garden") && item.includes("plot") ? 0.9 : 0.01,
      })
      const ahead = await written(model)
      ahead.learn({
        layers: [rules],
        ...(what.startsWith("subject")
          ? { terms: [{ subject: "plots", words: ["plot"] }] }
          : {}),
      })
      await settled(model)
      expect(kept()).toEqual([ada])
    }
  )

  it("stays while the model has yet to say whether it is about a closed topic", async () => {
    let away = false
    const model = fakeModel({
      before: () => {
        if (away) throw new Error("away")
      },
    })
    const ahead = await written(model)
    away = true
    ahead.learn({ layers: [layer([open, line("group:garden", 0)], [garden])] })
    await settled(model)
    expect(kept()).toHaveLength(2)
  })

  it("is deleted for an AI model or an assistant alone, when only that one is closed", async () => {
    const [claude, model] = ["claude", "anthropic"].map((party) =>
      line("area:email", 45, [], party)
    )
    for (const [left, hide] of [
      [claude, [""]],
      [model, [" bare"]],
    ] as const) {
      letters({ id: `mail${hide[0]}` })
      const asked = fakeModel()
      const { ahead } = setUp(asked)
      const both = [claude, model].flatMap((one) => one ?? [])
      ahead.learn({ layers: [layer(both)] })
      await settled(asked)
      ahead.learn({ layers: [layer(left === undefined ? [] : [left])] })
      await settled(asked)
      expect(
        db
          .prepare("SELECT DISTINCT hide FROM access_summaries")
          .all()
          .map((row) => row["hide"])
      ).toEqual(hide)
      await ahead.stop()
    }
  })

  it("is deleted when it told a reader more than any may have now", async () => {
    const model = fakeModel()
    const ahead = await written(model)
    ahead.learn({ layers: [layer([line("area:email", 45, ["amounts"])])] })
    await settled(model)
    expect(kept()).toEqual([])
  })
})

it("prepares open mail however much closed mail came in after it", async () => {
  letters(
    ...Array.from({ length: 820 }, (_, i) => ({
      id: `c${String(i)}`,
      from: "Cleo Varn",
    })),
    { id: "open" }
  )
  const model = fakeModel()
  const { ahead, reader, logged } = setUp(model)
  const read = vi.spyOn(reader, "read")
  ahead.learn({
    layers: [
      layer(
        [line("area:email", 45), line("group:cleo", 0)],
        [personGroup("cleo", ["cleo.varn@example.invalid"])]
      ),
    ],
  })
  await vi.waitFor(() => expect(logged).toHaveLength(1), 20_000)
  expect(model.prompts).toHaveLength(1)
  expect(model.prompts[0]).toContain("plot open")
  // The text of a closed one is not even read.
  expect(read).toHaveBeenCalledTimes(1)
}, 30_000)

describe("the caches", () => {
  it("drop what was made of a payment when the payment goes", async () => {
    db.exec(
      `INSERT INTO accounts (id, connector, name, currency, entity_id) VALUES ('acc', 'simplefin', 'Checking', 'USD', '${entityId}')`
    )
    for (const id of ["one", "two"])
      db.prepare(
        `INSERT INTO transactions (id, account_id, entity_id, posted_at, amount_cents, currency, description, raw_json, ingested_at)
         VALUES (?, 'acc', ?, '2030-01-09T00:00:00.000Z', -100, 'USD', ?, '{}', 'now')`
      ).run(id, entityId, `SHOP ${id}`)
    const model = fakeModel()
    const { ahead } = setUp(model)
    ahead.learn({ layers: [layer([line("area:money", 45, ["sensitive"])])] })
    await settled(model)
    const kept = () => [
      db.prepare("SELECT count(*) AS n FROM access_items").get()?.["n"],
      db.prepare("SELECT count(*) AS n FROM access_topics").get()?.["n"],
    ]
    expect(kept()).toEqual([2, 2])
    db.exec("DELETE FROM transactions WHERE id = 'one'")
    expect(kept()).toEqual([1, 1])
  })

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
