import type { DatabaseSync } from "node:sqlite"
import {
  ACCESS_DIAL,
  decide,
  maskedText,
  seeZone,
  summaryCap,
  viewItem,
} from "@eido/schemas"
import type { AccessHide, GateAccessRules } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { assistantAsk } from "../assistant/ask"
import {
  GROUP_CHAT,
  MIRA,
  TOBIN,
  chatWith,
  namePeople,
  own as ownText,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { ledgerFixture } from "../ledger/ledger.test-support"
import {
  fakeModel,
  itemsAt,
  layer,
  line,
  nothingUnasked,
  personGroup,
  rulesOf,
  senderGroup,
  topicGroup,
} from "./access.test-support"
import type { FakeModel } from "./access.test-support"
import { SENSITIVE_TERMS } from "../propose/sensitivity"
import { createAhead } from "./ahead"
import type { Ahead } from "./ahead"
import { createLook } from "./look"
import { tryAccess } from "./try"
import { judgeUnit } from "./model"
import type { AccessTopic } from "./topics"
import { createUnitReader } from "./units"
import type { PlacedUnit, UnitReader } from "./units"

// Texts are the most private thing eido holds. No way out of core gives anything of one unless the
// owner opened texts themself, by a line or by the dial, whatever else is open.

const NOW = Date.parse("2030-01-10T12:00:00.000Z")
const never = new AbortController().signal
const SAID = "The inspection found a leak"
let db: DatabaseSync
let entityId: string
let reader: UnitReader
let ahead: Ahead | undefined

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  reader = createUnitReader(db, () => new Set(), nothingUnasked)
  await syncTexts(db, entityId, [
    text("t1", "2030-01-10T09:00:00.000Z", SAID),
    ownText("t2", "2030-01-10T09:01:00.000Z", "Which inspection?"),
  ])
})
afterEach(async () => {
  await ahead?.stop()
  ahead = undefined
})

const mira = personGroup("mira", [MIRA])
const written = senderGroup("written", ["written"])
const garden = topicGroup("garden", "Garden", ["email", "texts"])
/** A model that finds every topic in everything, and repeats all it reads. */
const model = (): FakeModel =>
  fakeModel({
    topic: (topic) => (topic.includes("Garden") ? 1 : 0),
    summary: (item) => item,
    reply: (request) =>
      request.kind === "ask.plan"
        ? JSON.stringify({ terms: ["inspection"], wants: "find" })
        : request.kind === "ask.answer"
          ? "It found something."
          : undefined,
  })

/** What a remote agent gets by asking a question, twice if something had to be judged for it. */
async function byAsking(rules: GateAccessRules, using: FakeModel) {
  let unjudged = 0
  const first = await askOnce(rules, using, async (unit, topics) => {
    unjudged += 1
    const read = reader.read(unit.ref)
    if (read !== undefined)
      await judgeUnit({ db, client: using.client, model: using }, read, topics)
  })
  return unjudged === 0 ? first : askOnce(rules, using)
}

async function askOnce(
  rules: GateAccessRules,
  using: FakeModel,
  judge?: (unit: PlacedUnit, topics: readonly AccessTopic[]) => Promise<void>
) {
  const judging: Promise<void>[] = []
  const answer = await assistantAsk(
    {
      question: "What did the inspection find?",
      party: "claude",
      rules: rulesOf(rules),
    },
    {
      db,
      reader,
      textsCurrent: () => true,
      model: using,
      queue: using.queue,
      timezone: "Etc/UTC",
      budgetTokens: 3_000,
      stepMs: 1,
      ...(judge === undefined
        ? {}
        : {
            wanted: (...item: Parameters<typeof judge>) =>
              judging.push(judge(...item)),
          }),
    }
  )
  await Promise.all(judging)
  return answer
}

/** What the gate gets of a look at texts under these rules, facts and then every word. */
async function byLooking(rules: GateAccessRules, using: FakeModel) {
  ahead = createAhead({ db, reader, log: () => undefined, now: () => NOW })
  ahead.learn({ layers: [rules] })
  const { look, texts } = createLook({
    db,
    reader,
    model: () => Promise.resolve(using),
    opensArea: ahead.opensArea,
    textsCurrent: () => true,
    wanted: ahead.want,
    words: ahead.words,
    listed: ahead.listed,
    now: () => NOW,
  })
  const facts = await look(
    {
      kind: "look",
      area: "texts",
      days: 30,
      limit: 10,
      party: "claude",
      layers: [rules],
    },
    never
  )
  const [day] = await itemsAt(reader, { area: "texts", since: new Date(0) })
  const words = await texts(
    {
      kind: "look_texts",
      items: [
        {
          id: day?.id ?? "",
          version: day?.version ?? "",
          part: "every",
          cap: 0,
          hide: [],
        },
      ],
    },
    never
  )
  return { facts, words: words.items }
}

/** What the test bench shows of the same text. */
const byTrying = (rules: GateAccessRules, using: FakeModel) =>
  tryAccess(
    { area: "texts", who: MIRA, text: SAID, party: "claude", rules },
    using,
    { terms: {}, flags: [], current: true },
    reader.senders,
    never
  )

const elsewhere = (
  ["email", "money", "docs", "calendar", "todos"] as const
).map((area) => line(`area:${area}`, 100))

describe("invariant: texts nobody opened", () => {
  it.each<[string, GateAccessRules]>([
    ["nothing is", layer()],
    ["every other area is", layer(elsewhere)],
    ["the dial is at its first setting", layer([], [], 1)],
    [
      "someone, a kind of sender and a topic are, in mail alone",
      layer(
        [
          line("group:email/mira", 100),
          line("group:email/written", 100),
          line("group:email/garden", 100),
          line("group:email/garden+mira", 100),
        ],
        [mira, written, garden]
      ),
    ],
    [
      "they are for another party",
      layer([line("area:texts", 100, [], "eido")]),
    ],
  ])("reach nobody when %s", async (_, rules) => {
    const using = model()
    expect(await byAsking(rules, using)).toEqual({
      status: "no_match",
      answer: "",
      used: [],
    })
    const { facts, words } = await byLooking(rules, using)
    expect(facts).toEqual({ items: [], more: false })
    expect(words).toEqual([{ id: words[0]?.id, unknown: true }])
    // Nothing above gave the model a text either. The bench reads only what the owner typed there.
    expect(using.prompts.join("\n")).not.toContain("leak")
    const tried = await byTrying(rules, using)
    expect(tried).toMatchObject({ see: 0, gets: "nothing" })
    expect([tried.who, tried.about, tried.text]).toEqual([
      undefined,
      undefined,
      undefined,
    ])
    expect(using.summarized()).toBe(0)
  })

  it("reach nobody through a look that they were closed after", async () => {
    const facts = { open: true }
    const { look, texts } = createLook({
      db,
      reader,
      model: () => Promise.resolve(model()),
      opensArea: () => facts.open,
      textsCurrent: () => true,
      wanted: () => undefined,
      words: () => ({ terms: SENSITIVE_TERMS, flags: [] }),
      listed: () => ({ shown: [] }),
      now: () => NOW,
    })
    const { items } = await look(
      {
        kind: "look",
        area: "texts",
        days: 30,
        limit: 10,
        party: "claude",
        layers: [layer([line("area:texts", 100)])],
      },
      never
    )
    expect(items).toHaveLength(1)
    facts.open = false
    expect(
      await texts(
        {
          kind: "look_texts",
          items: items.map(({ id, version }) => ({
            id,
            version,
            part: "every",
            cap: 0,
            hide: [],
          })),
        },
        never
      )
    ).toEqual({ items: [] })
  })
})

describe("invariant: texts of another choice than the owner has now", () => {
  const rules = layer([line("area:texts", 100)])
  /** Core, whose texts stop being those of what is open after it was asked this many times. */
  function core(answers: number) {
    let asked = 0
    const textsCurrent = (): boolean => (asked += 1) <= answers
    const using = model()
    return {
      using,
      textsCurrent,
      ...createLook({
        db,
        reader,
        model: () => Promise.resolve(using),
        opensArea: () => true,
        textsCurrent,
        wanted: () => undefined,
        words: () => ({ terms: {}, flags: [] }),
        listed: () => ({ shown: [] }),
        stepMs: 1,
        now: () => NOW,
      }),
    }
  }
  const job = {
    kind: "look" as const,
    area: "texts" as const,
    days: 30,
    limit: 5,
    party: "claude",
    layers: [rules],
  }

  it("invariant: are given by no job, from the start or once that changed while core answered", async () => {
    const [unit] = await itemsAt(reader, { area: "texts", since: new Date(0) })
    if (unit === undefined) throw new Error("no item")
    const { id, version } = unit
    for (const answers of [0, 1])
      expect(await core(answers).look(job, never), String(answers)).toEqual({
        items: [],
        more: false,
      })
    for (const answers of [0, 1])
      expect(
        await core(answers).look({ ...job, about: "inspection" }, never),
        String(answers)
      ).toEqual({ items: [], more: false })
    // The first two answers go to the look that reported the item.
    for (const answers of [2, 3]) {
      const one = core(answers)
      expect((await one.look(job, never)).items).toHaveLength(1)
      const every = { id, version, part: "every" as const, cap: 0, hide: [] }
      expect(
        await one.texts({ kind: "look_texts", items: [every] }, never),
        String(answers)
      ).toEqual({ items: [] })
    }
    const { party, layers } = job
    const target = { kind: "text_target" as const, item: id, party, layers }
    for (const answers of [0, 1])
      expect(await core(answers).target(target, never)).toEqual({})
    expect(await core(2).target(target, never)).toHaveProperty("target")
  })

  it("invariant: are read by no question, and their answer is held back when that changed meanwhile", async () => {
    const asked = (answers: number) => {
      const { using, textsCurrent } = core(answers)
      return assistantAsk(
        {
          question: "What did the inspection find?",
          party: "claude",
          rules: rulesOf(rules),
        },
        {
          db,
          reader,
          textsCurrent,
          timezone: "Etc/UTC",
          model: using,
          queue: using.queue,
          budgetTokens: 3_000,
          stepMs: 1,
        }
      ).then((answer) => ({ answer, prompts: using.prompts.join("\n") }))
    }
    const closed = await asked(0)
    expect(closed.answer.status).toBe("no_match")
    expect(closed.prompts).not.toContain("leak")
    const meanwhile = await asked(3)
    expect(meanwhile.prompts).toContain("leak")
    expect(meanwhile.answer).toEqual({
      status: "withheld",
      answer: "",
      used: [],
    })
    expect((await asked(9)).answer.status).toBe("answered")
  })
})

describe("texts the owner opened", () => {
  it.each<[string, GateAccessRules]>([
    ["with a line", layer([line("area:texts", 100)])],
    ["with the dial", layer([], [], 5)],
    ["for one person", layer([line("group:mira", 100)], [mira])],
    [
      "for anyone they wrote to",
      layer([line("group:written", 100)], [written]),
    ],
    [
      "for one topic with one person",
      layer([line("group:texts/garden+mira", 100)], [mira, garden]),
    ],
  ])("are read when that was %s", async (_, rules) => {
    const using = model()
    const answered = await byAsking(rules, using)
    expect(answered).toMatchObject({
      status: "answered",
      used: [{ area: "texts", addresses: [MIRA], senderKinds: ["written"] }],
    })
    expect(using.prompts.join("\n")).toContain("leak")
    const { facts, words } = await byLooking(rules, using)
    expect(facts.items).toMatchObject([
      { addresses: [MIRA], senderKinds: ["written"] },
    ])
    expect(words[0]?.text).toContain("leak")
    expect(await byTrying(rules, using)).toMatchObject({
      see: 100,
      gets: "view",
      text: [{ text: SAID }],
    })
  })
})

describe("invariant: who a conversation is with, at every setting of the dial", () => {
  const SILENT = "+15555550177"
  const NAMES = /Zoe|Zoë|O.Brien|Brien|Kit|Marsh|Hall crew|tobin@|🐻/iu
  const HANDLES = new RegExp(`5555550123|5555550177|555-0177|${TOBIN}`)

  /** The group: one who writes, one who writes and has no name, and one who only reads along. */
  async function group(): Promise<void> {
    await syncTexts(db, entityId, [
      text("g1", "2030-01-10T10:00:00.000Z", "Kit and O’Brien said yes", {
        chat: GROUP_CHAT,
      }),
      ownText("g2", "2030-01-10T10:01:00.000Z", "Thanks Zoe, call 555-0177", {
        chat: GROUP_CHAT,
      }),
      text("g3", "2030-01-10T10:02:00.000Z", "Hall crew at six", {
        chat: GROUP_CHAT,
        sender: TOBIN,
      }),
    ])
    namePeople(db, [
      chatWith(
        GROUP_CHAT,
        { [MIRA]: "Zoë O’Brien", [TOBIN]: null, [SILENT]: "Kit Marsh 🐻" },
        { title: "Hall crew" }
      ),
    ])
  }

  /** What a party gets of the group's day, with a model that says all it reads the other way round. */
  async function shown(see: number, given: readonly AccessHide[]) {
    await group()
    const hide = [...given]
    const retelling = fakeModel({
      summary: (item) => item.split(/\s+/u).reverse().join(" "),
    })
    const { look, texts } = createLook({
      db,
      reader,
      model: () => Promise.resolve(retelling),
      opensArea: () => true,
      textsCurrent: () => true,
      wanted: () => undefined,
      words: () => ({ terms: {}, flags: [] }),
      listed: () => ({ shown: [] }),
      stepMs: 1,
      now: () => NOW,
    })
    const { items } = await look(
      {
        kind: "look",
        area: "texts",
        days: 2,
        limit: 1,
        party: "claude",
        layers: [layer([line("area:texts", see, hide)])],
      },
      never
    )
    const [fact] = items
    const zone = seeZone(see)
    if (fact === undefined || zone === "nothing" || zone === "count")
      throw new Error("nothing to show")
    const cap = summaryCap(see, 5_000)
    const answer = await texts(
      {
        kind: "look_texts",
        items: [{ id: fact.id, version: fact.version, part: zone, cap, hide }],
      },
      never
    )
    const [item] = answer.items
    if (item === undefined) throw new Error("no text")
    // As the gate does with it.
    const view = viewItem(
      { ...item, id: "x", length: 5_000 },
      { see, hide },
      { terms: {}, flags: [] }
    )
    if (typeof view !== "object") throw new Error("no view")
    const said = (part: "who" | "about" | "text") =>
      maskedText(view[part] ?? [])
    return { who: said("who"), about: said("about"), text: said("text") }
  }

  const settings = ACCESS_DIAL.flatMap(({ name }, dial) => {
    const { see, hide } = decide(
      [{ ...layer([]), dial }],
      { area: "texts", groups: [] },
      "claude"
    )
    return see > 10 ? [[name, see, [...hide]] as const] : []
  })

  it("is tested at each setting that gives an item", () => {
    expect(settings.map(([name]) => name)).toEqual([
      "Balanced",
      "Open",
      "Relay",
    ])
  })

  it.each(settings)(
    "gives names at %s, and no number or address where contact details are hidden",
    async (_, see, hide) => {
      const { who } = await shown(see, hide)
      expect(who).toContain("Zoë O’Brien")
      expect(who).toContain("Kit Marsh")
      const closed = await shown(see, [...hide, "contact"])
      expect(closed.who).toBe("Zoë O’Brien, [hidden], Kit Marsh 🐻")
      const all = Object.values(closed).join("\n")
      expect(all).not.toMatch(HANDLES)
      if (see > 95) expect(all).toContain("Zoë O’Brien: Kit and O’Brien")
      if (see > 95) expect(all).toContain("[hidden]: Hall crew at six")
    }
  )

  it.each(settings)(
    "gives no name at %s once people are hidden",
    async (_, see, hide) => {
      const all = await shown(see, [...hide, "people"])
      expect(all.who).toBe("[hidden]")
      expect(Object.values(all).join("\n")).not.toMatch(NAMES)
      if (see > 29) expect(all.text).toMatch(/said yes|yes said/)
      if (see > 95) expect(all.text).toContain("[hidden] at six")
    }
  )

  it.each([
    ["is closed", 0, "no_match"],
    ["may be read", 100, "answered"],
  ] as const)(
    "goes by a line about someone who only reads along, when it %s",
    async (_, see, status) => {
      await group()
      const using = model()
      const answer = await assistantAsk(
        {
          question: "Who said yes?",
          party: "claude",
          rules: rulesOf(
            layer(
              [line("area:texts", 100), line("group:kit", see)],
              [personGroup("kit", [SILENT])]
            )
          ),
        },
        {
          db,
          reader,
          textsCurrent: () => true,
          timezone: "Etc/UTC",
          model: using,
          queue: fakeModel({
            reply: (request) =>
              request.kind === "ask.plan"
                ? JSON.stringify({ terms: ["yes"], wants: "find" })
                : "It was agreed.",
          }).queue,
          budgetTokens: 3_000,
        }
      )
      expect(answer.status).toBe(status)
    }
  )
})
