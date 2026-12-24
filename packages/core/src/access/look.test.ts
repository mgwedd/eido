import type { DatabaseSync } from "node:sqlite"
import {
  validateGateAssistantLookFacts,
  validateGateAssistantLookTexts,
  validateGateAssistantTextTarget,
} from "@eido/schemas"
import type { AccessHide } from "@eido/schemas"
import { beforeEach, describe, expect, it } from "vitest"
import {
  GROUP_CHAT,
  MIRA,
  MIRA_CHAT,
  TOBIN,
  chatWith,
  nameMira,
  namePeople,
  own as ownText,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { mail, sha } from "../context/context.test-support"
import type { MailSpec } from "../context/context.test-support"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { cachedText, fakeModel } from "./access.test-support"
import type { FakeModel } from "./access.test-support"
import { createLook } from "./look"
import type { LookDeps } from "./look"
import { createUnitReader } from "./units"
import type { AccessUnit } from "./units"

const NOW = Date.parse("2030-01-10T12:00:00.000Z")
const never = new AbortController().signal
const boats = { id: "boats", name: "Boats", about: "" }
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
        body: `The survey of boat ${spec.id} is booked.`,
        subject: `Note ${spec.id}`,
        ...spec,
      }),
      entityId,
    }))
  )

function setUp(model: FakeModel, over: Partial<LookDeps> = {}) {
  const wanted: { unit: AccessUnit; length: number | undefined }[] = []
  const look = createLook({
    db,
    reader: createUnitReader(db, () => new Set()),
    model: () => Promise.resolve(model),
    opensArea: () => true,
    worthJudging: () => true,
    wanted: (unit, _topics, length) => wanted.push({ unit, length }),
    terms: () => ({}),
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
  topics: [boats],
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
        line.includes("Boats") && item.includes("boat")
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
          addresses: ["ada.quill@example.invalid", "cleo.varn@example.invalid"],
          matches: { topics: [{ group: "boats", sure: 92 }], unjudged: [] },
          sensitive: false,
          length: 31,
        },
        {
          id: b,
          addresses: [
            "ada.quill@example.invalid",
            "bram.oster@example.invalid",
          ],
          matches: { topics: [{ group: "boats", sure: 3 }], unjudged: [] },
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
      ask({ topics: [{ ...boats, about: "buying a boat" }] }),
      never
    )
    expect(model.judged()).toBe(2)
    expect(model.prompts[1]).toContain("t1: Boats (buying a boat)")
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
        matches: { topics: [], unjudged: ["boats"] },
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
      matches: { topics: [], unjudged: ["boats"] },
      sensitive: true,
    })
  })

  it("does not spend the model on an item the rules open to nobody", async () => {
    letters({ id: "a" })
    const model = fakeModel()
    const { look, wanted } = setUp(model, { worthJudging: () => false })
    const facts = await look(ask(), never)
    expect(facts.items[0]?.matches.unjudged).toEqual(["boats"])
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

describe("look_texts", () => {
  const BODY = "The survey of boat a is booked."

  it("gives each part only what it names", async () => {
    const [a = "", b = "", c = "", d = ""] = letters(
      { id: "a" },
      { id: "b" },
      { id: "c" },
      { id: "d" }
    )
    const { look, texts: read } = setUp(
      fakeModel({ summary: () => "A survey is booked." })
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
        length: 31,
        summary: "A survey is booked.",
      },
      {
        id: d,
        ...who,
        when: "2030-01-06T08:00:00.000Z",
        about: "Note d",
        length: 31,
        text: "The survey of boat d is booked.",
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
    expect(JSON.stringify(items)).not.toContain("survey")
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
    expect(await read(job, never)).toEqual({ items: [] })
    await look(ask(), never)
    expect((await read(job, never)).items).toHaveLength(1)
    expect(await read(job, never)).toEqual({ items: [] })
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
    await look(ask({ area: "texts" }), never)
    expect((await read(job, never)).items[0]?.text).toContain("biopsy")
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

describe("what was looked for", () => {
  it("invariant: never confirms a word that is hidden from whoever asked", async () => {
    letters({
      id: "a",
      body: "Dana Whitlock moved the survey. Call 555-0100.",
    })
    const { look, texts: read } = setUp(fakeModel())
    const given = async (about: string, hide: AccessHide[]) => {
      const { items } = await look(ask({ about }), never)
      const job = texts({ id: items[0]?.id ?? "none", part: "every", hide })
      return (await read({ ...job, about }, never)).items.length
    }
    // A search takes near misses, so one of them must not tell either.
    for (const about of ["whitlock", "whitlok", "dana"]) {
      expect(await given(about, []), about).toBe(1)
      expect(await given(about, ["people"]), about).toBe(0)
    }
    expect(await given("0100", ["people"])).toBe(1)
    expect(await given("0100", ["contact"])).toBe(0)
    expect(await given("whitlock survey", ["people"])).toBe(1)
  })

  it("invariant: gives texts by someone's name only to who may see names", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-09T09:00:00.000Z", "Lunch on Friday?"),
    ])
    nameMira(db)
    const { look, texts: read } = setUp(fakeModel())
    const given = async (hide: AccessHide[]) => {
      const { items } = await look(ask({ area: "texts", about: "mira" }), never)
      expect(items).toHaveLength(1)
      const job = texts({ id: items[0]?.id ?? "", part: "who", hide })
      return (await read({ ...job, about: "mira" }, never)).items
    }
    expect(await given(["contact"])).toMatchObject([{ who: "Mira Holt" }])
    expect(await given(["people"])).toEqual([])
  })
})

describe("text_target", () => {
  const target = (item: string) => ({
    kind: "text_target" as const,
    item,
    topics: [boats],
  })
  const idOf = async (): Promise<string> => {
    const { items } = await setUp(fakeModel()).look(
      ask({ area: "texts" }),
      never
    )
    return items[0]?.id ?? ""
  }

  it("names the one person a conversation is with, on the service they last used, and judges the item", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-08T09:00:00.000Z", "Hi", { service: "iMessage" }),
      text("t2", "2030-01-09T09:00:00.000Z", "The boat?", { service: "SMS" }),
    ])
    nameMira(db)
    const { look, target: find } = setUp(fakeModel({ topic: () => 0.9 }))
    const { items } = await look(ask({ area: "texts" }), never)
    const answer = await find(target(items[0]?.id ?? ""), never)
    expect(validateGateAssistantTextTarget(answer).ok).toBe(true)
    expect(answer).toMatchObject({
      target: {
        item: {
          addresses: [MIRA],
          matches: { topics: [{ group: "boats", sure: 90 }], unjudged: [] },
          sensitive: true,
        },
        conversation: MIRA_CHAT,
        to: MIRA,
        service: "SMS",
      },
    })
    expect(JSON.stringify(answer)).not.toMatch(/Holt|The boat/)
  })

  it("says that a topic was not judged while the model is away", async () => {
    await syncTexts(db, entityId, [text("t1", "2030-01-09T09:00:00.000Z", "a")])
    const id = await idOf()
    const { target: find } = setUp(fakeModel(), {
      model: () => Promise.reject(new Error("away")),
    })
    // Another topic: the first is known from the look above.
    const dogs = { id: "dogs", name: "Dogs", about: "" }
    expect(await find({ ...target(id), topics: [dogs] }, never)).toMatchObject({
      target: { item: { matches: { topics: [], unjudged: ["dogs"] } } },
    })
  })

  it("gives none for a group, a service eido cannot send over, a closed area or an id of nothing", async () => {
    const { target: find } = setUp(fakeModel())
    await syncTexts(db, entityId, [
      text("g1", "2030-01-08T09:00:00.000Z", "Hi all", { chat: GROUP_CHAT }),
    ])
    const group = await idOf()
    expect(await find(target(group), never)).toEqual({})
    // One person writes, and the gate knows of another who only reads.
    namePeople(db, [chatWith(GROUP_CHAT, { [MIRA]: null, [TOBIN]: null })])
    expect(await find(target(group), never)).toEqual({})
    const [mailed = ""] = letters({ id: "a" })
    for (const other of [mailed, "nothing", MIRA_CHAT, MIRA])
      expect(await find(target(other), never), other).toEqual({})

    await syncTexts(db, entityId, [
      text("t1", "2030-01-09T09:00:00.000Z", "Hi", { service: "RCS" }),
    ])
    const direct = await idOf()
    expect(await find(target(direct), never)).toEqual({})
    await syncTexts(db, entityId, [
      text("t2", "2030-01-09T10:00:00.000Z", "Hi", { service: "SMS" }),
    ])
    expect(await find(target(direct), never)).toHaveProperty("target")
    const { target: closed } = setUp(fakeModel(), { opensArea: () => false })
    expect(await closed(target(direct), never)).toEqual({})
  })

  it("gives none once the conversation closed, nor where the other person never wrote", async () => {
    await syncTexts(db, entityId, [
      ownText("t1", "2030-01-08T09:00:00.000Z", "Hi"),
    ])
    const { target: find } = setUp(fakeModel())
    expect(await find(target(await idOf()), never)).toEqual({})
    await syncTexts(db, entityId, [text("t2", "2030-01-09T09:00:00.000Z", "a")])
    const id = await idOf()
    expect(await find(target(id), never)).toHaveProperty("target")
    await syncTexts(db, entityId, [], [GROUP_CHAT])
    expect(await find(target(id), never)).toEqual({})
  })
})
