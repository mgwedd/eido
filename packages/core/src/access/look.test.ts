import type { DatabaseSync } from "node:sqlite"
import {
  validateGateAssistantLookFacts,
  validateGateAssistantLookTexts,
  validateGateAssistantTextTarget,
} from "@eido/schemas"
import type { AccessHide, GateAccessRules } from "@eido/schemas"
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
import { attachment, mail, sha } from "../context/context.test-support"
import type { MailSpec } from "../context/context.test-support"
import { createMemoryStore } from "../memory/store"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import {
  cachedText,
  fakeModel,
  layer,
  line,
  nothingUnasked,
  personGroup,
  topicGroup,
} from "./access.test-support"
import type { FakeModel } from "./access.test-support"
import { insertObligation } from "../ledger/store"
import { owe } from "../prepared/prepared.test-support"
import { SENSITIVE_TERMS } from "../propose/sensitivity"
import { createLook } from "./look"
import type { Look, LookDeps } from "./look"
import { judgeUnit } from "./model"
import { SENSITIVE_TOPIC } from "./topics"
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

const letters = (
  ...specs: (Partial<MailSpec> & { id: string; named?: string })[]
): string[] =>
  addDocs(
    db,
    specs.map(({ named, ...spec }, i) => ({
      ...mail({
        date: `2030-01-0${String(9 - i)}T08:00:00.000Z`,
        body: `The inspection of plot ${spec.id} is booked.`,
        subject: `Note ${spec.id}`,
        ...spec,
      }),
      ...(named === undefined
        ? {}
        : { names: [{ role: "from" as const, name: named }] }),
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
    textsCurrent: () => true,
    wanted: (unit, _topics, summary) => wanted.push({ unit, ...summary }),
    words: () => ({ terms: SENSITIVE_TERMS, flags: [] }),
    listed: () => ({ shown: [] }),
    now: () => NOW,
    stepMs: 1,
    ...over,
  })
  return { ...look, wanted }
}

type Asked = Parameters<ReturnType<typeof createLook>["look"]>[0]
/** A look at one area, open this far with these topics to judge. */
const ask = ({
  topics = [garden],
  see = 100,
  hide = ["sensitive"],
  area = "email",
  ...over
}: Partial<Asked> & {
  topics?: { id: string; name: string; about: string }[]
  see?: number
  hide?: AccessHide[]
} = {}): Asked => ({
  kind: "look",
  area,
  days: 30,
  limit: 10,
  party: "claude",
  layers: [
    layer(
      [
        line(`area:${area}`, see, hide),
        ...topics.map(({ id }) => line(`group:${id}`, see, hide)),
      ],
      topics.map(({ id, name, about }) => topicGroup(id, name, [area], about))
    ),
  ],
  ...over,
})
/** A job for the texts of these items. The version of a mail that was stored once is its id. */
const texts = (
  ...items: {
    id: string
    version?: string
    part: "who" | "about" | "summary" | "every"
    cap?: number
    hide?: AccessHide[]
  }[]
) => ({
  kind: "look_texts" as const,
  items: items.map(({ id, version = id, cap = 0, hide = [], ...item }) => ({
    ...item,
    id,
    version,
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
  it("reports facts, and no content but the subject for the gate", async () => {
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
          version: a,
          addresses: ["ada.quill@example.invalid"],
          others: ["cleo.varn@example.invalid"],
          matches: { topics: [{ group: "garden", sure: 92 }], unjudged: [] },
          sensitive: false,
          length: 35,
          titled: "Note a",
        },
        {
          id: b,
          version: b,
          addresses: ["ada.quill@example.invalid"],
          others: ["bram.oster@example.invalid"],
          matches: { topics: [{ group: "garden", sure: 3 }], unjudged: [] },
          sensitive: true,
          length: 21,
          titled: "Note b",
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

  /** Rules that give nothing of Cleo's mail, and all of the rest. */
  const withoutCleo = [
    layer(
      [line("area:email", 100, ["sensitive"]), line("group:cleo", 0)],
      [personGroup("cleo", ["cleo.varn@example.invalid"])]
    ),
  ]

  it.each([undefined, "inspection"])(
    "invariant: leaves out what the rules never give before it counts or judges anything (%s)",
    async (about) => {
      const shut = Array.from({ length: 320 }, (_, i) => ({
        id: `c${String(i)}`,
        from: "Cleo Varn",
        date: "2030-01-09T08:00:00.000Z",
      }))
      const [open = ""] = letters(
        { id: "open", date: "2030-01-02T08:00:00.000Z" },
        ...shut
      )
      const model = fakeModel()
      const { look, wanted } = setUp(model)
      const found = await look(
        ask({
          layers: withoutCleo,
          limit: 5,
          ...(about === undefined ? {} : { about }),
        }),
        never
      )
      // A search has only what was judged before, and nothing was.
      const seen = about === undefined ? [open] : []
      expect(found.items.map(({ id }) => id)).toEqual(seen)
      expect(found.more).toBe(false)
      expect(model.judged()).toBe(seen.length)
      expect(wanted.map(({ unit }) => unit.id)).toEqual(
        about === undefined ? [] : [open]
      )
    },
    30_000
  )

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

describe("a search", () => {
  const found = async (
    set: ReturnType<typeof setUp>,
    about: string,
    over: Parameters<typeof ask>[0] = {}
  ) => {
    // Nothing is hidden for being sensitive, so nothing has to be judged.
    const answer = await set.look(
      ask({ topics: [], hide: [], about, ...over }),
      never
    )
    expect(validateGateAssistantLookFacts(answer).ok).toBe(true)
    return answer.items.map(({ id, words }) => ({ id, words }))
  }

  it("says how many of the words are in what the reader is given of each item, the most first", async () => {
    const [a = "", b = ""] = letters(
      {
        id: "a",
        subject: "Roof",
        body: "The shed is dry.",
        named: "Ada Quill",
      },
      { id: "b", subject: "Shed roof", body: "Dinner.", named: "Ada Quill" }
    )
    const set = setUp(fakeModel())
    expect(await found(set, "the shed roof", { see: 25 })).toEqual([
      { id: b, words: 2 },
      { id: a, words: 1 },
    ])
    expect(await found(set, "the shed roof")).toEqual([
      { id: a, words: 2 },
      { id: b, words: 2 },
    ])
    // Only who each is with, so nothing of the subject. A count holds no word at all.
    expect(await found(set, "the shed roof", { see: 20 })).toEqual([])
    expect(await found(set, "quill", { see: 20 })).toHaveLength(2)
    expect(await found(set, "quill", { see: 10 })).toEqual([])
  })

  it("invariant: a word that is hidden from the reader finds nothing", async () => {
    letters({
      id: "a",
      named: "Ada Quill",
      subject: "Shed",
      body: "Call 555-0142, it costs $420. The door code is Maple7Lantern.",
    })
    const set = setUp(fakeModel())
    for (const [about, hide] of [
      ["quill", "people"],
      ["0142", "contact"],
      ["420", "amounts"],
    ] as const) {
      expect(await found(set, about)).toHaveLength(1)
      expect(await found(set, about, { hide: [hide] })).toEqual([])
    }
    expect(await found(set, "maple7lantern")).toEqual([])
    expect(await found(set, "door")).toHaveLength(1)
  })

  it("invariant: asks the model nothing, and has what was not judged judged for the next time", async () => {
    const [id = ""] = letters({ id: "a", subject: "Shed" })
    const model = fakeModel()
    const set = setUp(model)
    const over = { topics: [garden], hide: ["sensitive" as const] }
    expect(await found(set, "shed", over)).toEqual([])
    expect(model.requests).toEqual([])
    expect(set.wanted.map(({ unit }) => unit.id)).toEqual([id])
    // A list may ask it. What it says then holds for a search too.
    await set.look(ask(), never)
    expect(await found(set, "shed", over)).toEqual([{ id, words: 1 }])
    expect(set.wanted).toHaveLength(1)
  })

  it("invariant: takes as long over items it leaves out as over none", async () => {
    letters(
      ...Array.from({ length: 40 }, (_, i) => ({
        id: `m${String(i)}`,
        date: "2030-01-09T08:00:00.000Z",
        subject: "Note",
        body: "The biopsy of the plot.",
      }))
    )
    const set = setUp(fakeModel(), { stepMs: 1_500 })
    const steps = async (about: string) => {
      const from = performance.now()
      expect(await found(set, about, { see: 25 })).toEqual([])
      return Math.round((performance.now() - from) / 1_500)
    }
    expect([await steps("biopsy"), await steps("zeppelin")]).toEqual([1, 1])
  }, 30_000)

  it("goes by a summary that is written, and has the others written for later", async () => {
    const [id = ""] = letters({
      id: "a",
      subject: "Note",
      body: `${"Filler words here. ".repeat(40)}The dahlia bed is dug.`,
    })
    const set = setUp(fakeModel({ summary: () => "The dahlia bed is dug." }))
    expect(await found(set, "dahlia", { see: 70 })).toEqual([])
    expect(set.wanted.map(({ unit }) => unit.id)).toEqual([id])
    await set.look(ask({ hide: [], see: 70 }), never)
    await set.texts(texts({ id, part: "summary", cap: 400 }), never)
    expect(await found(set, "dahlia", { see: 70 })).toHaveLength(1)
  })

  it("invariant: has nothing judged or written on account of a word that is hidden", async () => {
    const [id = ""] = letters({
      id: "a",
      named: "Dana Whitlock",
      subject: "Shed",
      body: `Ask Dana Whitlock. ${"Filler words here. ".repeat(40)}`,
    })
    for (const over of [
      { topics: [garden], hide: ["sensitive", "people"] as const, see: 100 },
      { hide: ["people"] as const, see: 70 },
    ]) {
      const set = setUp(fakeModel())
      const wanted = async (about: string) => {
        const search = { ...over, hide: [...over.hide] }
        expect(await found(set, about, search)).toHaveLength(
          about === "shed" && over.see === 70 ? 1 : 0
        )
        return set.wanted.splice(0).map(({ unit }) => unit.id)
      }
      expect(await wanted("whitlock")).toEqual([])
      expect(await wanted("quinnell")).toEqual([])
      expect(await wanted("filler")).toEqual([id])
    }
  })

  const apart = {
    items: [],
    titled: [
      {
        area: "email" as const,
        between: ["Fence panel, ", ""],
        since: "2030-01-05T08:00:00.000Z",
      },
    ],
  }

  it("invariant: calls a mail of such a thread private for no word that may be the name", async () => {
    const [id = ""] = letters({ id: "a", subject: "Fence panel, Divorce Desk" })
    const set = setUp(fakeModel({ topic: () => 0.01 }))
    const facts = async (over: Parameters<typeof ask>[0]) =>
      (await set.look(ask({ topics: [], ...over }), never)).items
    expect(await facts({})).toMatchObject([{ id, sensitive: true }])
    expect(await facts({ about: "panel" })).toEqual([])
    expect(await facts({ apart })).toMatchObject([{ id, sensitive: false }])
    expect(await facts({ apart, about: "panel" })).toMatchObject([{ id }])
    const thread = async (own?: typeof apart) =>
      (await set.thread([], own, never))(id).map(({ sensitive }) => sensitive)
    expect(await thread()).toEqual([true])
    expect(await thread(apart)).toEqual([false])
  })

  it("invariant: finds a mail of a thread the reader began by what it wrote there, and by nothing else", async () => {
    const [id = ""] = letters({
      id: "a",
      named: "Dana Whitlock",
      subject: "Re: Fence panel, Dana Whitlock",
      body: "Dana Whitlock here, about the fee.",
    })
    // Where people show too: which name it is would say whom the stand-in stands for.
    for (const hide of [[], ["people" as const]]) {
      const set = setUp(fakeModel())
      const search = (about: string) => found(set, about, { apart, hide })
      expect(await search("panel fence fee")).toEqual([{ id, words: 2 }])
      for (const about of ["whitlock", "quinnell", "fee"])
        expect(await search(about), about).toEqual([])
    }
    expect(await found(setUp(fakeModel()), "whitlock")).toHaveLength(1)
  })

  it("puts an item whose date the reader is not given after the others with as many words", async () => {
    const [a = "", b = "", c = ""] = letters(
      { id: "a", from: "Cleo Varn", body: "The shed." },
      { id: "b", body: "The shed." },
      { id: "c", from: "Cleo Varn", body: "The shed roof." }
    )
    const layers: GateAccessRules[] = [
      layer(
        [line("area:email", 100), line("group:cleo", 100, ["when"])],
        [personGroup("cleo", ["cleo.varn@example.invalid"])]
      ),
    ]
    const set = setUp(fakeModel())
    expect(await found(set, "shed roof", { layers })).toEqual([
      { id: c, words: 2 },
      { id: b, words: 1 },
      { id: a, words: 1 },
    ])
  })

  it("invariant: whether an item is found never depends on what another item holds", async () => {
    letters({ id: "open", named: "Catherine Vale", body: "The roof is done." })
    const set = setUp(fakeModel())
    const guesses = ["cathryn", "roofs", "vail", "dahlia"]
    const which = async () => {
      const held: boolean[] = []
      for (const about of guesses)
        held.push(
          (await found(set, about)).some(({ id }) => id === sha("open"))
        )
      return held
    }
    expect(await which()).toEqual([true, true, true, false])
    // Another item now holds each of the words as the reader spells it.
    letters({
      id: "other",
      named: "Cathryn Vail",
      body: "Dahlias, a dahlia and the roofs.",
    })
    expect(await which()).toEqual([true, true, true, false])
  })

  it("gives nothing of an area that was closed since", async () => {
    letters({ id: "a", subject: "Shed" })
    const closed = setUp(fakeModel(), { opensArea: () => false })
    expect(await found(closed, "shed")).toEqual([])
  })
})

describe("the mails of a thread", () => {
  const thread = (id: string, body: string): void => {
    addDocs(db, [
      {
        ...mail({ id, date: "2030-01-08T08:00:00.000Z", body }),
        headers: { references: [], threadId: "t1" },
        entityId,
      },
    ])
  }
  const PLANS = { id: "plans", name: "Plans", about: "" }

  it("goes by what was judged of every mail of the thread, and asks the model nothing", async () => {
    thread("a", "The inspection is booked.")
    thread("b", "See you there.")
    letters({ id: "other", body: "My surgery went well." })
    const model = fakeModel({
      topic: (line, item) =>
        item.includes(line.includes("Plans") ? "booked" : "surgery")
          ? 0.9
          : 0.02,
    })
    const { look, thread: judgedBefore, wanted } = setUp(model)
    const ofAll = async () => {
      const mails = await judgedBefore([PLANS], undefined, never)
      return ["a", "b", "other"].map((id) =>
        Object.fromEntries(
          mails(sha(id)).map(({ id, sensitive, matches }) => [
            id,
            [sensitive, matches.topics[0]?.sure ?? "unjudged"],
          ])
        )
      )
    }
    // Nothing is judged yet, so all of it counts as sensitive and is judged next.
    const unknown = [true, "unjudged"]
    const both = { [sha("a")]: unknown, [sha("b")]: unknown }
    expect(await ofAll()).toEqual([both, both, { [sha("other")]: unknown }])
    expect(model.requests).toEqual([])
    expect(new Set(wanted.map(({ unit }) => unit.id))).toEqual(
      new Set([sha("a"), sha("b"), sha("other")])
    )
    await look(ask({ topics: [PLANS] }), never)
    const judged = { [sha("a")]: [false, 90], [sha("b")]: [false, 2] }
    expect(await ofAll()).toEqual([
      judged,
      judged,
      { [sha("other")]: [true, 2] },
    ])
    // One new mail in the thread that nobody judged comes with the rest.
    thread("c", "The biopsy is on Friday.")
    expect((await ofAll())[0]).toEqual({ ...judged, [sha("c")]: unknown })
  })

  it("counts one that the owner's words make sensitive as such, whatever the model says", async () => {
    letters({ id: "a", subject: "Therapy on Friday" }, { id: "b" })
    const set = setUp(fakeModel({ topic: () => 0.02 }))
    await set.look(ask(), never)
    const mails = await set.thread([], undefined, never)
    expect(
      ["a", "b"].map((id) => mails(sha(id)).map((one) => one.sensitive))
    ).toEqual([[true], [false]])
  })

  it("says who each is from, and nothing of a thread nobody can be given or that is gone", async () => {
    letters({ id: "a" })
    const mails = await setUp(fakeModel()).thread([], undefined, never)
    const [only] = mails(sha("a"))
    expect(only).toMatchObject({ area: "email", version: sha("a") })
    expect(only?.addresses.length).toBeGreaterThan(0)
    expect(JSON.stringify(only)).not.toContain("inspection")
    expect(mails(sha("gone"))).toEqual([])
    thread("few", "Hello")
    addDocs(db, [
      {
        ...mail({
          id: "many",
          date: "2030-01-08T09:00:00.000Z",
          body: "Hello",
        }),
        headers: { references: [], threadId: "t1" },
        addresses: Array.from({ length: 70 }, (_, i) => ({
          role: "to" as const,
          address: `p${String(i)}@example.com`,
        })),
        entityId,
      },
    ])
    expect(mails(sha("few"))).toEqual([])
  })

  it("takes every mail for sensitive while there is no model", async () => {
    letters({ id: "a" })
    const model = fakeModel({ topic: () => 0.02 })
    await setUp(model).look(ask(), never)
    const away = setUp(model, {
      model: () => Promise.reject(new Error("away")),
    })
    const sensitive = async ({ thread: of }: Pick<Look, "thread">) =>
      (await of([], undefined, never))(sha("a")).map((one) => one.sensitive)
    expect(await sensitive(away)).toEqual([true])
    expect(await sensitive(setUp(model))).toEqual([false])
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
    const { look, wanted } = setUp(model)
    const search = async (hide: AccessHide[]) =>
      (await look(ask({ about: "shed", hide }), never)).items
    expect(await search(["sensitive"])).toEqual([])
    expect(wanted.map(({ unit }) => unit.id)).toEqual([sha("plan")])
    const plan = createUnitReader(
      db,
      () => new Set(),
      nothingUnasked
    ).ofDocument(sha("plan"))
    if (plan === undefined) throw new Error("expected the plan")
    const asking = { db, client: model.client, model }
    await judgeUnit(asking, plan, [SENSITIVE_TOPIC, garden])
    await judgeUnit(asking, plan, [SENSITIVE_TOPIC, garden])
    expect(model.judged()).toBe(2)
    // Its mail is about the garden and it is not: enough to close it, not to open it.
    expect(await search([])).toMatchObject([
      {
        id: sha("plan"),
        partOf: sha("a"),
        matches: { topics: [{ group: "garden", sure: 69 }], unjudged: [] },
      },
    ])
    // Nor may it be found where its mail is on a private subject.
    expect(await search(["sensitive"])).toEqual([])
  })

  it("invariant: is private where the owner's words name who its mail is from or its subject", async () => {
    letters(
      { id: "a", subject: "Your divorce" },
      { id: "b", from: "Divorce Desk" },
      { id: "c", subject: "The plot" }
    )
    addDocs(
      db,
      ["a", "b", "c"].map((id) => ({
        ...attachment(`scan-${id}`, id, "The inspection is booked."),
        occurredAt: "2030-01-08T08:00:00.000Z",
        entityId,
      }))
    )
    const model = fakeModel({ topic: () => 0.01 })
    const { look } = setUp(model)
    const reader = createUnitReader(db, () => new Set(), nothingUnasked)
    for (const id of ["a", "b", "c"]) {
      const scan = reader.ofDocument(sha(`scan-${id}`))
      if (scan === undefined) throw new Error("expected the scan")
      await judgeUnit({ db, client: model.client, model }, scan, [
        SENSITIVE_TOPIC,
      ])
    }
    const { items } = await look(
      ask({ topics: [], about: "inspection" }),
      never
    )
    expect(
      items.flatMap(({ id, partOf }) => (partOf === undefined ? [] : [id]))
    ).toEqual([sha("scan-c")])
  })
})

describe("look_texts", () => {
  const BODY = "The inspection of plot a is booked."

  it.each([
    ["changed", [{ later: true }]],
    ["deleted", []],
  ])(
    "does not give a memory as it was once it is %s, whatever the model is still writing",
    async (how, given) => {
      const memories = createMemoryStore({ db })
      const id = async (text: string) => {
        const saved = await memories.save(text, { origin: "list" })
        return saved.ok ? saved.memory.id : ""
      }
      const tea = await id("My budget for tea is 1250")
      const slow = await id("I like long walks by the river in spring")
      const late: { write?: () => Promise<unknown> } = {}
      const model = fakeModel({
        before: async (request) => {
          if (request.kind === "digest.summarize") await late.write?.()
        },
      })
      const { look, texts: read } = setUp(model)
      const listed = await look(ask({ area: "memories", topics: [] }), never)
      const asItIs = (id: string) => ({
        id,
        version: listed.items.find((item) => item.id === id)?.version ?? "",
      })
      late.write = () =>
        how === "changed"
          ? memories.change(tea, "I like tea")
          : memories.remove(tea)
      const { items } = await read(
        texts(
          { ...asItIs(tea), part: "every" },
          { ...asItIs(slow), part: "summary", cap: 80 }
        ),
        never
      )
      expect(items.filter((item) => item.id === tea)).toEqual(
        given.map((item) => ({ id: tea, ...item }))
      )
      expect(items.find((item) => item.id === slow)).toHaveProperty("summary")
    }
  )

  it("sums up a mail of the reader's own thread without what it repeats, and any other whole", async () => {
    const quoted = "Ten on Saturday with Dana Whitlock?"
    const [id = ""] = letters({ id: "a", body: `Ten is fine.\n\n> ${quoted}` })
    const model = fakeModel({
      summary: (item) => (item.includes("Saturday") ? "All of it." : "Ten."),
    })
    const { look, texts: read } = setUp(model)
    const summary = async (own?: true) => {
      await look(ask(), never)
      const { items, ...job } = texts({ id, part: "summary", cap: 80 })
      const { items: given } = await read(
        {
          ...job,
          items: items.map((item) => ({
            ...item,
            ...(own === undefined ? {} : { own }),
          })),
        },
        never
      )
      return given[0]?.summary
    }
    // One after the other, so that neither is given for the other.
    expect(await summary()).toBe("All of it.")
    expect(await summary(true)).toBe("Ten.")
    expect(await summary()).toBe("All of it.")
  })

  it("invariant: hides no word of another mail for what stands as a password in the reader's own thread", async () => {
    const [a = "", b = ""] = letters(
      { id: "a", body: "The wifi password is velvetharbor." },
      { id: "b", body: "We met at velvetharbor." }
    )
    const { look, texts: read } = setUp(fakeModel())
    await look(ask(), never)
    const other = async (own?: true) => {
      const { items, ...job } = texts(
        { id: a, part: "every" },
        { id: b, part: "every" }
      )
      const { items: given } = await read(
        {
          ...job,
          items: items.map((item) =>
            item.id === a && own !== undefined ? { ...item, own } : item
          ),
        },
        never
      )
      return given.find(({ id }) => id === b)?.text
    }
    expect(await other()).toBe("We met at [hidden].")
    expect(await other(true)).toBe("We met at velvetharbor.")
  })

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
    const from = { address: "ada.quill@example.invalid", who: true }
    const who = {
      who: "ada.quill@example.invalid",
      names: ["ada", "quill", "bram", "oster"],
      people: [from],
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

  it("answers only for what a look reported, for two minutes", async () => {
    const [a = ""] = letters({ id: "a" })
    let at = NOW
    const { look, texts: read } = setUp(fakeModel(), { now: () => at })
    const job = texts({ id: a, part: "every" })
    expect(await read(job, never)).toEqual({
      items: [{ id: a, unknown: true }],
    })
    await look(ask(), never)
    at += 120_000
    expect((await read(job, never)).items).toHaveLength(1)
    at += 1
    expect((await read(job, never)).items).toEqual([{ id: a, unknown: true }])
  })

  it("answers each of two looks that overlap", async () => {
    const [a = ""] = letters({ id: "a" })
    const { look, texts: read } = setUp(fakeModel())
    await look(ask(), never)
    await look(ask(), never)
    const job = texts({ id: a, part: "every" })
    for (const { items } of [await read(job, never), await read(job, never)])
      expect(items).toMatchObject([{ id: a, text: BODY }])
  })

  it("invariant: never gives a text that came in after the look was decided on", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-09T09:00:00.000Z", "Lunch?"),
    ])
    const { look, texts: read } = setUp(fakeModel())
    const { items } = await look(ask({ area: "texts" }), never)
    const { id = "", version } = items[0] ?? {}
    await syncTexts(db, entityId, [
      text("t2", "2030-01-09T09:01:00.000Z", "The biopsy is back"),
    ])
    expect(await read(texts({ id, version, part: "every" }), never)).toEqual({
      items: [{ id, later: true }],
    })
  })

  it("invariant: a group's own name can make it sensitive, and no search finds it by that name", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-09T09:00:00.000Z", "At six in the hall?", {
        chat: GROUP_CHAT,
      }),
    ])
    namePeople(db, [
      chatWith(
        GROUP_CHAT,
        { [MIRA]: null },
        { group: true, title: "Biopsy support" }
      ),
    ])
    const { look } = setUp(fakeModel())
    const { items } = await look(
      ask({ area: "texts", hide: ["sensitive"] }),
      never
    )
    expect(items).toMatchObject([{ sensitive: true }])
    for (const about of ["biopsy", "hall"])
      expect(
        (await look(ask({ area: "texts", hide: [], about }), never)).items
      ).toHaveLength(about === "hall" ? 1 : 0)
  })

  it("invariant: gives each of two looks no other version of an item than the one it saw", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-09T09:00:00.000Z", "Lunch?"),
    ])
    const { look, texts: read } = setUp(fakeModel())
    const seen = async () => {
      const { items } = await look(ask({ area: "texts" }), never)
      const { id = "", version } = items[0] ?? {}
      return { id, job: texts({ id, version, part: "every" }) }
    }
    const before = await seen()
    await syncTexts(db, entityId, [
      text("t2", "2030-01-09T09:01:00.000Z", "The biopsy is back"),
    ])
    const after = await seen()
    expect((await read(before.job, never)).items).toEqual([
      { id: before.id, later: true },
    ])
    expect((await read(after.job, never)).items).toMatchObject([
      { id: before.id, text: expect.stringContaining("biopsy") as string },
    ])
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
    const { id = "", version } = items[0] ?? {}
    expect(
      (await read(texts({ id, version, part: "about" }), never)).items
    ).toEqual([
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

  it("invariant: cuts nothing hidden in two, in a long text, a title or a payment", async () => {
    const row =
      "The plot costs 6500 euros, says Mr Dov Arkin, on 17 February 2031. "
    const half =
      /costs (?!\[hidden\])|says (?!\[hidden\])|on (?!\[hidden\]|$)\S/
    const ids = letters(
      ...Array.from({ length: 9 }, (_, i) => ({
        id: `m${String(i)}`,
        date: "2030-01-05T08:00:00.000Z",
        // Another place to cut at in each.
        subject: `${"x".repeat(7 * i)} ${row.repeat(20)}`,
        body: `${"x".repeat(5 * i)} ${row.repeat(i === 0 ? 900 : 200)}`,
      }))
    )
    const { look, texts: read } = setUp(fakeModel())
    const given = async (
      area: "email" | "money",
      set: { id: string; version?: string }[],
      hide: AccessHide[],
      cap = 0
    ) => {
      await look(ask({ area }), never)
      const { items } = await read(
        texts(
          ...set.map(({ id, version }) => ({
            id,
            version,
            hide,
            cap,
            part: cap > 0 ? ("summary" as const) : ("every" as const),
          }))
        ),
        never
      )
      return items
    }
    // Alone it is cut at its own limit, and with others at its share of the answer.
    for (const set of [ids.slice(0, 1), ids])
      for (const { about = "", text = "" } of await given(
        "email",
        set.map((id) => ({ id })),
        ["amounts", "people", "when"]
      )) {
        expect(about.length).toBeLessThanOrEqual(500)
        expect(about.replace(/(?:costs|says|on)$/, "")).not.toMatch(half)
        expect(text.length).toBeGreaterThan(3_000)
        expect(text.replace(/(?:costs|says|on)$/, "")).not.toMatch(half)
      }
    db.exec(
      `INSERT INTO accounts (id, connector, name, currency, entity_id) VALUES ('acc', 'simplefin', 'Checking', 'USD', '${entityId}');
       INSERT INTO transactions (id, account_id, entity_id, posted_at, amount_cents, currency, description, raw_json, ingested_at)
       VALUES ('one', 'acc', '${entityId}', '2030-01-08T00:00:00.000Z', -4500, 'USD', 'GARDEN CENTRE NORTH BRANCH LARGER ORDERS FOR ROW 6500 euros', '{}', '2030-01-08T00:00:00.000Z')`
    )
    const { items } = await look(ask({ area: "money" }), never)
    const [payment] = await given("money", items.slice(0, 1), ["amounts"], 80)
    expect(payment?.summary).toMatch(/ORDERS FOR ROW(?: \[hidden\])?/)
    expect(payment?.summary).not.toContain("6500")
  }, 60_000)

  /** Every word of these mails, as one answer gives them. */
  const everyWord = async (
    set: ReturnType<typeof setUp>,
    ids: string[],
    beside: string[] = []
  ) => {
    await set.look(ask(), never)
    const { items } = await set.texts(
      {
        ...texts(...ids.map((id) => ({ id, part: "every" as const }))),
        ...(beside.length === 0
          ? {}
          : { beside: beside.map((id) => ({ id, version: id })) }),
      },
      never
    )
    return items.map(({ about, text }) => `${about ?? ""} | ${text ?? ""}`)
  }

  it("invariant: a password that one item gives away is hidden in every other of the answer", async () => {
    const [a = "", b = ""] = letters(
      {
        id: "a",
        subject: "At home",
        body: "The wifi password is velvetharbor.",
      },
      {
        id: "b",
        subject: "Re: velvetharbor",
        body: "Is Velvetharbor for guests?",
      }
    )
    const set = setUp(fakeModel({ topic: () => 0.01 }))
    expect(await everyWord(set, [a, b])).toEqual([
      "At home | The wifi password is [hidden].",
      "Re: [hidden] | Is [hidden] for guests?",
    ])
    // An answer can take more than one job. Each names the items of the others.
    expect(await everyWord(set, [b], [a])).toEqual([
      "Re: [hidden] | Is [hidden] for guests?",
    ])
    // Alone, nothing says what it is. The decision names this limit.
    expect(await everyWord(set, [b])).toEqual([
      "Re: velvetharbor | Is Velvetharbor for guests?",
    ])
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

describe("a search in texts", () => {
  it("invariant: finds texts by someone's name only for who may see names", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-09T09:00:00.000Z", "Is lunch at noon?"),
    ])
    nameMira(db)
    const { look } = setUp(fakeModel())
    const found = async (about: string, see: number, hide: AccessHide[]) =>
      (await look(ask({ area: "texts", about, topics: [], see, hide }), never))
        .items
    expect(await found("mira", 100, ["contact"])).toMatchObject([{ words: 1 }])
    expect(await found("mira", 15, ["contact"])).toMatchObject([{ words: 1 }])
    expect(await found("mira lunch", 100, [])).toMatchObject([{ words: 2 }])
    expect(await found("mira", 100, ["people"])).toEqual([])
    // A word that is hidden counts as one that stands nowhere.
    expect(await found("mira lunch", 100, ["people"])).toMatchObject([
      { words: 1 },
    ])
    expect(await found("dana lunch", 100, ["people"])).toMatchObject([
      { words: 1 },
    ])
    // The number is on it, and nobody is given it: not even that it is there.
    expect(await found("5555550123", 100, [])).toEqual([])
  })
})

describe("text_target", () => {
  const target = (item: string, topic = garden) => {
    const { party, layers } = ask({ area: "texts", topics: [topic], hide: [] })
    return { kind: "text_target" as const, item, party, layers }
  }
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
      text("t2", "2030-01-09T09:00:00.000Z", "The hedge?", { service: "SMS" }),
    ])
    nameMira(db)
    const { look, target: find } = setUp(fakeModel({ topic: () => 0.9 }))
    const { items } = await look(ask({ area: "texts", hide: [] }), never)
    const answer = await find(target(items[0]?.id ?? ""), never)
    expect(validateGateAssistantTextTarget(answer).ok).toBe(true)
    expect(answer).toMatchObject({
      target: {
        item: {
          addresses: [MIRA],
          matches: { topics: [{ group: "garden", sure: 90 }], unjudged: [] },
          sensitive: true,
        },
        conversation: MIRA_CHAT,
        to: MIRA,
        service: "SMS",
      },
    })
    expect(JSON.stringify(answer)).not.toMatch(/Holt|The hedge/)
  })

  it("says that a topic was not judged while the model is away", async () => {
    await syncTexts(db, entityId, [text("t1", "2030-01-09T09:00:00.000Z", "a")])
    const id = await idOf()
    const { target: find } = setUp(fakeModel(), {
      model: () => Promise.reject(new Error("away")),
    })
    // Another topic: the first is known from the look above.
    const dogs = { id: "dogs", name: "Dogs", about: "" }
    expect(await find(target(id, dogs), never)).toMatchObject({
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
