import type { DatabaseSync } from "node:sqlite"
import {
  validateGateAssistantLookFacts,
  validateGateAssistantLookFound,
  validateGateAssistantLookTexts,
} from "@eido/schemas"
import type { AccessHide } from "@eido/schemas"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  MIRA,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { attachment, mail, sha } from "../context/context.test-support"
import type { MailSpec } from "../context/context.test-support"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { cachedText, fakeModel, nothingUnasked } from "./access.test-support"
import type { FakeModel } from "./access.test-support"
import { insertObligation } from "../ledger/store"
import { owe } from "../prepared/prepared.test-support"
import { SENSITIVE_TERMS } from "../propose/sensitivity"
import { createLook } from "./look"
import type { LookDeps } from "./look"
import { createUnitReader } from "./units"
import type { WantedUnit } from "./ahead"

const NOW = Date.parse("2030-01-10T12:00:00.000Z")
const never = new AbortController().signal
const garden = { id: "garden", name: "Garden", about: "" }
let db: DatabaseSync
let entityId: string

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})

const letters = (...specs: (Partial<MailSpec> & { id: string })[]): string[] =>
  addDocs(
    db,
    specs.map((spec, i) => ({
      ...mail({
        date: `2030-01-0${String(9 - i)}T08:00:00.000Z`,
        body: `The inspection of plot ${spec.id} is booked.`,
        subject: `Note ${spec.id}`,
        ...spec,
      }),
      entityId,
    }))
  )

function setUp(model: FakeModel, over: Partial<LookDeps> = {}) {
  const wanted: { unit: WantedUnit; length?: number }[] = []
  const look = createLook({
    db,
    reader: createUnitReader(db, () => new Set(), nothingUnasked),
    model: () => Promise.resolve(model),
    opensArea: () => true,
    worthJudging: () => true,
    wanted: (unit, _topics, summary) => wanted.push({ unit, ...summary }),
    terms: () => SENSITIVE_TERMS,
    now: () => NOW,
    ...over,
  })
  return { ...look, wanted }
}

const ask = (
  over: Partial<Parameters<ReturnType<typeof createLook>["look"]>[0]> = {}
) => ({
  kind: "look" as const,
  area: "email" as const,
  days: 30,
  limit: 10,
  topics: [garden],
  ...over,
})
const texts = (
  ...items: {
    id: string
    part: "who" | "about" | "summary" | "every"
    cap?: number
    hide?: AccessHide[]
  }[]
) => ({
  kind: "look_texts" as const,
  items: items.map(({ cap = 0, hide = [], ...item }) => ({
    ...item,
    cap,
    hide,
  })),
})

/** A model that never answers: a call ends only when it is given up. */
const stuck = () =>
  fakeModel({
    before: (_, options) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () =>
          reject(new Error("given up"))
        )
      }),
  })

describe("look", () => {
  it("reports facts and never content", async () => {
    const [a, b] = letters(
      { id: "a", from: "Ada Quill", to: ["Cleo Varn"] },
      { id: "b", body: "My surgery went well." }
    )
    const model = fakeModel({
      topic: (line, item) =>
        line.includes("Garden") && item.includes("plot")
          ? 0.92
          : line.includes("Sensitive") && item.includes("surgery")
            ? 0.88
            : 0.03,
    })
    const facts = await setUp(model).look(ask(), never)
    expect(validateGateAssistantLookFacts(facts).ok).toBe(true)
    expect(facts).toEqual({
      more: false,
      items: [
        {
          id: a,
          addresses: ["ada.quill@example.invalid"],
          others: ["cleo.varn@example.invalid"],
          matches: { topics: [{ group: "garden", sure: 92 }], unjudged: [] },
          sensitive: false,
          length: 35,
        },
        {
          id: b,
          addresses: ["ada.quill@example.invalid"],
          others: ["bram.oster@example.invalid"],
          matches: { topics: [{ group: "garden", sure: 3 }], unjudged: [] },
          sensitive: true,
          length: 21,
        },
      ],
    })
  })

  it("judges an item once, and again when the topic is described another way", async () => {
    letters({ id: "a" })
    const model = fakeModel()
    const { look } = setUp(model)
    await look(ask(), never)
    await look(ask(), never)
    expect(model.judged()).toBe(1)
    const facts = await look(
      ask({ topics: [{ ...garden, about: "renting a plot" }] }),
      never
    )
    expect(model.judged()).toBe(2)
    expect(model.prompts[1]).toContain("t1: Garden (renting a plot)")
    // Whether it is sensitive was known, so only the topic was asked about.
    expect(model.prompts[1]).not.toContain("Sensitive subjects")
    expect(facts.items[0]?.matches.unjudged).toEqual([])
  })

  it("answers before its time is up with what it could not judge as unjudged", async () => {
    letters({ id: "a" }, { id: "b" })
    const { look, wanted } = setUp(stuck(), { deadlineMs: 30 })
    const facts = await look(ask(), never)
    expect(
      facts.items.map(({ matches, sensitive }) => ({ matches, sensitive }))
    ).toEqual(
      Array.from({ length: 2 }, () => ({
        matches: { topics: [], unjudged: ["garden"] },
        sensitive: true,
      }))
    )
    expect(wanted.map(({ unit }) => unit.id)).toEqual([sha("a"), sha("b")])
  })

  it("answers the same way when there is no model", async () => {
    letters({ id: "a" })
    const { look } = setUp(fakeModel(), {
      model: () => Promise.reject(new Error("local model is not configured")),
    })
    expect((await look(ask(), never)).items[0]).toMatchObject({
      matches: { topics: [], unjudged: ["garden"] },
      sensitive: true,
    })
  })

  it("does not spend the model on an item the rules open to nobody", async () => {
    letters({ id: "a" })
    const model = fakeModel()
    const { look, wanted } = setUp(model, { worthJudging: () => false })
    const facts = await look(ask(), never)
    expect(facts.items[0]?.matches.unjudged).toEqual(["garden"])
    expect(model.requests).toEqual([])
    expect(wanted).toEqual([])
  })

  it("never reports more than the gate reads", async () => {
    const people = Array.from(
      { length: 60 },
      (_, i) => `Person${String(i)} ${"x".repeat(150)}`
    )
    letters(
      ...Array.from({ length: 9 }, (_, i) => ({
        id: `m${String(i)}`,
        to: people.slice(0, 55),
      }))
    )
    const facts = await setUp(fakeModel()).look(ask(), never)
    expect(facts.more).toBe(true)
    expect(facts.items.length).toBeGreaterThan(0)
    expect(Buffer.byteLength(JSON.stringify(facts))).toBeLessThanOrEqual(
      64 * 1024
    )
  })

  it("lets the owner's own question in before the next item", async () => {
    letters({ id: "a" }, { id: "b" })
    const order: string[] = []
    let owner: Promise<unknown> = Promise.resolve()
    const model = fakeModel({
      before: (request) => {
        order.push(request.kind)
        if (order.length === 1)
          owner = model.queue.run("foreground", (client) =>
            client.complete({ kind: "ask.answer", system: "", messages: [] })
          )
      },
    })
    await setUp(model).look(ask(), never)
    await owner
    expect(order).toEqual([
      "extraction.document_type",
      "ask.answer",
      "extraction.document_type",
    ])
  })
})

describe("look_find", () => {
  const found = async (
    set: ReturnType<typeof setUp>,
    about: string,
    ...items: { id: string; see: number; hide?: AccessHide[] }[]
  ) => {
    const answer = await set.find(
      {
        kind: "look_find",
        about,
        items: items.map(({ hide = [], ...item }) => ({ ...item, hide })),
      },
      never
    )
    expect(validateGateAssistantLookFound(answer).ok).toBe(true)
    return answer.items
  }

  it("says how many of the words are in what the reader is given of each item", async () => {
    const [a = "", b = ""] = letters(
      { id: "a", subject: "Roof", body: "The shed is dry." },
      { id: "b", subject: "Shed roof", body: "Dinner." }
    )
    const set = setUp(fakeModel())
    await set.look(ask(), never)
    expect(
      await found(set, "the shed roof", { id: a, see: 25 }, { id: b, see: 25 })
    ).toEqual([
      { id: a, words: 1 },
      { id: b, words: 2 },
    ])
    expect(await found(set, "the shed roof", { id: a, see: 100 })).toEqual([
      { id: a, words: 2 },
    ])
    // Only who it is with, so nothing of the subject.
    expect(await found(set, "the shed roof", { id: b, see: 20 })).toEqual([])
  })

  it("invariant: a word that is hidden from the reader finds nothing", async () => {
    const [id = ""] = letters({
      id: "a",
      from: "Ada Quill",
      subject: "Shed",
      body: "Call 555-0142, it costs $420.",
    })
    const set = setUp(fakeModel())
    await set.look(ask(), never)
    for (const [about, hide] of [
      ["quill", "people"],
      ["0142", "contact"],
      ["420", "amounts"],
    ] as const) {
      expect(await found(set, about, { id, see: 100 })).toHaveLength(1)
      expect(await found(set, about, { id, see: 100, hide: [hide] })).toEqual(
        []
      )
    }
  })

  it("goes by a summary that is written, and has the others written for later", async () => {
    const [id = ""] = letters({
      id: "a",
      subject: "Note",
      body: `${"Filler words here. ".repeat(40)}The dahlia bed is dug.`,
    })
    const set = setUp(fakeModel({ summary: () => "The dahlia bed is dug." }))
    await set.look(ask(), never)
    expect(await found(set, "dahlia", { id, see: 70 })).toEqual([])
    expect(set.wanted.map(({ unit }) => unit.id)).toEqual([id])
    await set.texts(texts({ id, part: "summary", cap: 400 }), never)
    await set.look(ask(), never)
    expect(await found(set, "dahlia", { id, see: 70 })).toHaveLength(1)
  })

  it("answers nothing for an item no look reported, or that was closed since", async () => {
    const [id = ""] = letters({ id: "a", subject: "Shed" })
    const set = setUp(fakeModel())
    expect(await found(set, "shed", { id, see: 100 })).toEqual([])
    const closed = setUp(fakeModel(), {
      opensArea: vi.fn().mockReturnValueOnce(true).mockReturnValue(false),
    })
    await closed.look(ask(), never)
    expect(await found(closed, "shed", { id, see: 100 })).toEqual([])
  })
})

describe("whether a thread is sensitive", () => {
  const thread = (id: string, body: string): void => {
    addDocs(db, [
      {
        ...mail({ id, date: "2030-01-08T08:00:00.000Z", body }),
        headers: { references: [], threadId: "t1" },
        entityId,
      },
    ])
  }

  it("goes by what was judged of every mail of the thread, and asks the model nothing", async () => {
    thread("a", "The inspection is booked.")
    thread("b", "See you there.")
    letters({ id: "other", body: "My surgery went well." })
    const model = fakeModel({
      topic: (_, item) => (item.includes("surgery") ? 0.9 : 0.02),
    })
    const { look, sensitive: judgedBefore, wanted } = setUp(model)
    const ofAll = async () => {
      const sensitive = await judgedBefore(never)
      return [sensitive(sha("a")), sensitive(sha("b")), sensitive(sha("other"))]
    }
    // Nothing is judged yet, so all of it counts as sensitive and is judged next.
    expect(await ofAll()).toEqual([true, true, true])
    expect(model.requests).toEqual([])
    expect(new Set(wanted.map(({ unit }) => unit.id))).toEqual(
      new Set([sha("a"), sha("b"), sha("other")])
    )
    await look(ask({ topics: [] }), never)
    expect(await ofAll()).toEqual([false, false, true])
    // One new mail in the thread that nobody judged is enough.
    thread("c", "The biopsy is on Friday.")
    expect(await ofAll()).toEqual([true, true, true])
  })

  it("takes every thread for sensitive while there is no model, and one that is gone", async () => {
    letters({ id: "a" })
    const model = fakeModel({ topic: () => 0.02 })
    await setUp(model).look(ask(), never)
    const away = setUp(model, {
      model: () => Promise.reject(new Error("away")),
    })
    expect((await away.sensitive(never))(sha("a"))).toBe(true)
    const back = await setUp(model).sensitive(never)
    expect([back(sha("a")), back(sha("gone"))]).toEqual([false, true])
  })
})

describe("an attachment", () => {
  it("invariant: counts as what its mail is about as well, and is asked about once", async () => {
    letters({ id: "a", body: "The biopsy of plot a." })
    addDocs(db, [
      {
        ...attachment("plan", "a", "A plan of the shed."),
        occurredAt: "2030-01-08T08:00:00.000Z",
        entityId,
      },
    ])
    const model = fakeModel({
      topic: (line, item) =>
        (line.includes("Garden") && item.includes("plot")) ||
        (line.includes("Sensitive") && item.includes("biopsy"))
          ? 0.9
          : 0.02,
    })
    const { look } = setUp(model)
    const { items } = await look(ask({ about: "shed" }), never)
    expect(items).toMatchObject([
      {
        id: sha("plan"),
        partOf: sha("a"),
        sensitive: true,
        // Its mail is about the garden and it is not: enough to close it, not to open it.
        matches: { topics: [{ group: "garden", sure: 69 }], unjudged: [] },
      },
    ])
    expect(model.judged()).toBe(2)
    await look(ask({ about: "shed" }), never)
    expect(model.judged()).toBe(2)
  })
})

describe("look_texts", () => {
  const BODY = "The inspection of plot a is booked."

  it("gives each part only what it names", async () => {
    const [a = "", b = "", c = "", d = ""] = letters(
      { id: "a" },
      { id: "b" },
      { id: "c" },
      { id: "d" }
    )
    const { look, texts: read } = setUp(
      fakeModel({ summary: () => "An inspection is booked." })
    )
    await look(ask(), never)
    const { items } = await read(
      texts(
        { id: a, part: "who" },
        { id: b, part: "about" },
        { id: c, part: "summary", cap: 200 },
        { id: d, part: "every" }
      ),
      never
    )
    expect(validateGateAssistantLookTexts({ items }).ok).toBe(true)
    const who = {
      who: "ada.quill@example.invalid",
      names: ["ada", "quill", "bram", "oster"],
    }
    expect(items).toEqual([
      { id: a, ...who, when: "2030-01-09T08:00:00.000Z" },
      { id: b, ...who, when: "2030-01-08T08:00:00.000Z", about: "Note b" },
      {
        id: c,
        ...who,
        when: "2030-01-07T08:00:00.000Z",
        about: "Note c",
        length: 35,
        summary: "An inspection is booked.",
      },
      {
        id: d,
        ...who,
        when: "2030-01-06T08:00:00.000Z",
        about: "Note d",
        length: 35,
        text: "The inspection of plot d is booked.",
      },
    ])
  })

  it("says a summary comes later when the model is not done in time, and asks for it", async () => {
    const [a = ""] = letters({ id: "a" })
    const { look, wanted } = setUp(fakeModel())
    await look(ask(), never)
    expect(wanted).toEqual([])
    const slow = setUp(stuck(), { deadlineMs: 30 })
    await slow.look(ask({ topics: [] }), never)
    const { items } = await slow.texts(
      texts({ id: a, part: "summary", cap: 200 }),
      never
    )
    expect(items).toEqual([expect.objectContaining({ id: a, later: true })])
    expect(JSON.stringify(items)).not.toContain("inspection")
    expect(slow.wanted.at(-1)).toMatchObject({ unit: { id: a }, length: 180 })
  })

  it("writes a summary once, and a new one for another length", async () => {
    const [a = ""] = letters({ id: "a" })
    const model = fakeModel()
    const { look, texts: read } = setUp(model)
    for (const cap of [200, 190, 900]) {
      await look(ask(), never)
      await read(texts({ id: a, part: "summary", cap }), never)
    }
    expect(model.summarized()).toBe(2)
  })

  it("gives a shorter summary it has when a longer one is not done in time", async () => {
    const [a = ""] = letters({ id: "a" })
    const quick = setUp(fakeModel({ summary: () => "Booked." }))
    await quick.look(ask(), never)
    await quick.texts(texts({ id: a, part: "summary", cap: 80 }), never)
    const slow = setUp(stuck(), { deadlineMs: 30 })
    await slow.look(ask(), never)
    const { items } = await slow.texts(
      texts({ id: a, part: "summary", cap: 900 }),
      never
    )
    expect(items[0]).toMatchObject({ summary: "Booked." })
    expect(slow.wanted.at(-1)?.length).toBe(900)
  })

  it("answers only for what a look reported, and once", async () => {
    const [a = ""] = letters({ id: "a" })
    const { look, texts: read } = setUp(fakeModel())
    const job = texts({ id: a, part: "every" })
    expect(await read(job, never)).toEqual({
      items: [{ id: a, unknown: true }],
    })
    await look(ask(), never)
    expect((await read(job, never)).items).toHaveLength(1)
    expect(await read(job, never)).toEqual({
      items: [{ id: a, unknown: true }],
    })
  })

  it("invariant: never gives a text that came in after the look was decided on", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-09T09:00:00.000Z", "Lunch?"),
    ])
    const { look, texts: read } = setUp(fakeModel())
    const { items } = await look(ask({ area: "texts" }), never)
    const id = items[0]?.id ?? ""
    await syncTexts(db, entityId, [
      text("t2", "2030-01-09T09:01:00.000Z", "The biopsy is back"),
    ])
    expect(await read(texts({ id, part: "every" }), never)).toEqual({
      items: [{ id, later: true }],
    })
  })

  it("invariant: says later when two looks saw two versions of one item", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-09T09:00:00.000Z", "Lunch?"),
    ])
    const { look, texts: read } = setUp(fakeModel())
    await look(ask({ area: "texts" }), never)
    await syncTexts(db, entityId, [
      text("t2", "2030-01-09T09:01:00.000Z", "The biopsy is back"),
    ])
    const { items } = await look(ask({ area: "texts" }), never)
    const job = texts({ id: items[0]?.id ?? "", part: "every" })
    expect((await read(job, never)).items).toEqual([
      { id: items[0]?.id, later: true },
    ])
    // The other look asks as well, and then nobody is left who saw the first version.
    expect((await read(job, never)).items).toHaveLength(1)
    await look(ask({ area: "texts" }), never)
    expect((await read(job, never)).items[0]?.text).toContain("biopsy")
  })

  it("forgets the older version after a while, though somebody looks all the time", async () => {
    let now = NOW
    const { look, texts: read } = setUp(fakeModel(), { now: () => now })
    await syncTexts(db, entityId, [
      text("t1", "2030-01-09T09:00:00.000Z", "Lunch?"),
    ])
    await look(ask({ area: "texts" }), never)
    await syncTexts(db, entityId, [
      text("t2", "2030-01-09T09:01:00.000Z", "At noon"),
    ])
    for (let i = 0; i < 4; i += 1) {
      now += 60_000
      await look(ask({ area: "texts" }), never)
    }
    const { items } = await look(ask({ area: "texts" }), never)
    const job = texts({ id: items[0]?.id ?? "", part: "every" })
    expect((await read(job, never)).items[0]?.text).toContain("At noon")
  })

  it("says what a conversation is about in one line, since it has no subject", async () => {
    await syncTexts(db, entityId, [
      text(
        "t1",
        "2030-01-09T09:00:00.000Z",
        "Can you bring the cake on Sunday?"
      ),
    ])
    const { look, texts: read } = setUp(
      fakeModel({ summary: () => "Cake for Sunday" })
    )
    const { items } = await look(ask({ area: "texts" }), never)
    const id = items[0]?.id ?? ""
    expect((await read(texts({ id, part: "about" }), never)).items).toEqual([
      expect.objectContaining({ who: MIRA, about: "Cake for Sunday" }),
    ])
  })

  it("invariant: takes out what is hidden from a reader before the model reads the item", async () => {
    const body =
      "The inspection costs $1,200. Call Ada at 555-010-1234 on March 3. Then a biopsy. Bring gloves."
    const [a = ""] = letters({ id: "a", subject: "Ada's inspection", body })
    const model = fakeModel()
    const { look, texts: read } = setUp(model)
    const shown = async (hide: AccessHide[]) => {
      await look(ask({ topics: [] }), never)
      await read(texts({ id: a, part: "summary", cap: 200, hide }), never)
      return model.prompts.at(-1) ?? ""
    }
    const parts: [AccessHide, RegExp][] = [
      ["amounts", /1,200/],
      ["contact", /555-010|example\.invalid/],
      ["people", /Ada|ada\./],
      ["when", /March/],
      ["sensitive", /biopsy/],
    ]
    for (const [hide, said] of parts) {
      const prompt = await shown([hide])
      expect(prompt, hide).not.toMatch(said)
      expect(prompt, hide).toContain("Bring gloves")
      for (const [, other] of parts.filter(([kind]) => kind !== hide))
        expect(prompt, hide).toMatch(other)
    }
    const everything = await shown(parts.map(([hide]) => hide))
    expect(everything).toContain("Bring gloves")
    for (const [, said] of parts) expect(everything).not.toMatch(said)
  })

  it("keeps what it wrote for one reader from another that more is hidden from", async () => {
    const [a = ""] = letters({ id: "a", body: "The inspection costs $1,200." })
    const quick = setUp(fakeModel({ summary: () => "It is twelve hundred." }))
    await quick.look(ask(), never)
    await quick.texts(texts({ id: a, part: "summary", cap: 200 }), never)
    const slow = setUp(stuck(), { deadlineMs: 30 })
    await slow.look(ask(), never)
    const { items } = await slow.texts(
      texts({ id: a, part: "summary", cap: 200, hide: ["amounts"] }),
      never
    )
    expect(items[0]).toMatchObject({ later: true })
    expect(JSON.stringify(items)).not.toContain("twelve")
    expect(slow.wanted.at(-1)).toMatchObject({ length: 180, hide: ["amounts"] })
  })

  it("says that all of it is hidden without asking the model", async () => {
    const [a = ""] = letters({ id: "a", body: "The biopsy is back." })
    const model = fakeModel()
    const { look, texts: read } = setUp(model)
    await look(ask(), never)
    const { items } = await read(
      texts({ id: a, part: "summary", cap: 200, hide: ["sensitive"] }),
      never
    )
    expect(items[0]?.summary).toBe("[hidden]")
    expect(model.summarized()).toBe(0)
  })

  it("cuts long texts between words until the gate can read the answer", async () => {
    const ids = letters(
      ...["a", "b", "c"].map((id) => ({
        id,
        body: `${id} "quoted" word `.repeat(3_000),
      })),
      { id: "d", body: BODY }
    )
    const { look, texts: read } = setUp(fakeModel())
    await look(ask(), never)
    const answer = await read(
      texts(...ids.map((id) => ({ id, part: "every" as const }))),
      never
    )
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(
      64 * 1024
    )
    expect(answer.items[3]?.text).toBe(BODY)
    for (const item of answer.items.slice(0, 3)) {
      expect(item.length).toBe(48_000)
      expect(item.text?.length).toBeGreaterThan(10_000)
      expect(item.text).toMatch(/(?:"quoted"|word|[abc])$/)
    }
  })

  it("invariant: no part of a mail that holds a password gives the password", async () => {
    const [a = ""] = letters({
      id: "a",
      subject: "Password: Maple7Lantern",
      body: "Your password is Maple7Lantern and the code is 482913.",
    })
    const model = fakeModel({
      // The model repeats whatever it was given.
      summary: (item) => item.slice(item.indexOf("Your")),
    })
    const { look, texts: read } = setUp(model)
    for (const part of ["who", "about", "summary", "every"] as const) {
      const facts = await look(ask(), never)
      const answer = await read(texts({ id: a, part, cap: 4_000 }), never)
      expect(answer.items).toHaveLength(1)
      for (const said of [facts, answer, model.prompts, cachedText(db)])
        expect(JSON.stringify(said)).not.toMatch(/Maple7Lantern|482913/)
    }
  })
})

describe("look, for what is owed a reply", () => {
  const MARCH = Date.parse("2030-03-01T12:00:00.000Z")
  const march = () => setUp(fakeModel(), { now: () => MARCH })
  const owedIds = async (
    over: Parameters<typeof ask>[0] = {}
  ): Promise<string[]> => {
    const { items } = await march().look(ask({ owed: true, ...over }), never)
    return items.map(({ id }) => id)
  }

  it("gives the mail of each thread that somebody waits on, newest first", async () => {
    await owe(db, {
      thread: "lease",
      entityId,
      mails: [{ body: "Hello." }, { body: "Can we renew the lease?" }],
    })
    await owe(db, {
      thread: "boat",
      entityId,
      mails: [
        {
          subject: "Boat",
          body: "Is the boat sold?",
          date: "2030-02-20T08:00:00.000Z",
        },
      ],
    })
    await owe(db, {
      thread: "answered",
      entityId,
      status: "done",
      mails: [{ body: "Did you get this?" }],
    })
    await owe(db, {
      thread: "asked",
      entityId,
      direction: "waiting",
      mails: [{ body: "Could you call?" }],
    })
    expect(await owedIds()).toEqual([sha("boat-1"), sha("lease-2")])
    // Without it, the look gives every mail.
    expect(await owedIds({ owed: false })).toHaveLength(5)
    expect(await owedIds({ days: 10 })).toEqual([sha("boat-1")])
    expect(await owedIds({ about: "the lease" })).toEqual([sha("lease-2")])
    const cut = await march().look(ask({ owed: true, limit: 1 }), never)
    expect(cut).toMatchObject({ more: true, items: [{ id: sha("boat-1") }] })
  })

  it("gives no mail until the sent mail is in, when an answered thread still looks owed", async () => {
    await owe(db, { thread: "lease", entityId, mails: [{ body: "Renew?" }] })
    db.exec("DELETE FROM cursors WHERE stream = 'sent-complete'")
    expect(await owedIds()).toEqual([])
  })

  it("gives the day of texts with the question in it, and no mail beside it", async () => {
    await owe(db, { thread: "lease", entityId, mails: [{ body: "Renew?" }] })
    await syncTexts(db, entityId, [
      text("t1", "2030-02-26T09:00:00Z", "I am off."),
      text("t2", "2030-02-27T09:00:00Z", "Can you call me?"),
      text("t3", "2030-02-27T09:05:00Z", "It is about the boat."),
    ])
    const question = db
      .prepare("SELECT sha256 FROM message_facts WHERE guid = 't2'")
      .get()?.["sha256"]
    await insertObligation(db, {
      entityId,
      action: `Reply to ${MIRA}`,
      status: "open",
      docId: String(question),
      span: { start: 0, end: 3 },
      direction: "owed",
      threadId: "texts",
      anchorMessageId: String(question),
    })
    const { items } = await march().look(
      ask({ area: "texts", owed: true }),
      never
    )
    expect(items).toMatchObject([{ id: question, addresses: [MIRA] }])
    expect(await owedIds()).toEqual([sha("lease-1")])
    expect(await owedIds({ area: "docs" })).toEqual([])
  })
})
