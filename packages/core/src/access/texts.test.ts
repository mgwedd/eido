import type { DatabaseSync } from "node:sqlite"
import {
  ACCESS_DIAL,
  dialLevel,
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
  layer,
  line,
  personGroup,
  rulesOf,
  senderGroup,
  topicGroup,
} from "./access.test-support"
import type { FakeModel } from "./access.test-support"
import { createAhead } from "./ahead"
import type { Ahead } from "./ahead"
import { createLook } from "./look"
import { tryAccess } from "./try"
import { createUnitReader } from "./units"
import type { UnitReader } from "./units"

// Texts are the most private thing eido holds. No way out of core gives anything of one unless the
// owner opened texts themself, by a line or by the dial, whatever else is open.

const NOW = Date.parse("2030-01-10T12:00:00.000Z")
const never = new AbortController().signal
const SAID = "The survey found a leak"
let db: DatabaseSync
let entityId: string
let reader: UnitReader
let ahead: Ahead | undefined

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  reader = createUnitReader(db, () => new Set())
  await syncTexts(db, entityId, [
    text("t1", "2030-01-10T09:00:00.000Z", SAID),
    ownText("t2", "2030-01-10T09:01:00.000Z", "Which survey?"),
  ])
})
afterEach(async () => {
  await ahead?.stop()
  ahead = undefined
})

const mira = personGroup("mira", [MIRA])
const written = senderGroup("written", ["written"])
const boats = topicGroup("boats", "Boats", ["email", "texts"])
/** A model that finds every topic in everything, and repeats all it reads. */
const model = (): FakeModel =>
  fakeModel({
    topic: (topic) => (topic.includes("Boats") ? 1 : 0),
    summary: (item) => item,
    reply: (request) =>
      request.kind === "ask.plan"
        ? JSON.stringify({ terms: ["survey"], wants: "find" })
        : request.kind === "ask.answer"
          ? "It found something."
          : undefined,
  })

/** What a remote agent gets by asking a question. */
async function byAsking(rules: GateAccessRules, using: FakeModel) {
  return assistantAsk(
    {
      question: "What did the survey find?",
      party: "claude",
      rules: rulesOf(rules),
    },
    {
      db,
      reader,
      model: using,
      queue: using.queue,
      budgetTokens: 3_000,
    }
  )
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
    worthJudging: ahead.worthJudging,
    wanted: ahead.want,
    terms: ahead.terms,
    now: () => NOW,
  })
  const facts = await look(
    { kind: "look", area: "texts", days: 30, limit: 10, topics: [] },
    never
  )
  const id = reader.list({ area: "texts", since: new Date(0), limit: 1 })
    .units[0]?.id
  const words = await texts(
    {
      kind: "look_texts",
      items: [{ id: id ?? "", part: "every", cap: 0, hide: [] }],
    },
    never
  )
  return { facts, words }
}

/** What the test bench shows of the same text. */
const byTrying = (rules: GateAccessRules, using: FakeModel) =>
  tryAccess(
    { area: "texts", who: MIRA, text: SAID, party: "claude", rules },
    using,
    {},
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
          line("group:email/boats", 100),
          line("group:email/boats+mira", 100),
        ],
        [mira, written, boats]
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
    expect(await byLooking(rules, using)).toEqual({
      facts: { items: [], more: false },
      words: { items: [] },
    })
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
      worthJudging: () => true,
      wanted: () => undefined,
      terms: () => ({}),
      now: () => NOW,
    })
    const { items } = await look(
      { kind: "look", area: "texts", days: 30, limit: 10, topics: [] },
      never
    )
    expect(items).toHaveLength(1)
    facts.open = false
    expect(
      await texts(
        {
          kind: "look_texts",
          items: [{ id: items[0]?.id ?? "", part: "every", cap: 0, hide: [] }],
        },
        never
      )
    ).toEqual({ items: [] })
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
      layer([line("group:texts/boats+mira", 100)], [mira, boats]),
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
    expect(words.items[0]?.text).toContain("leak")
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

  /** What a party gets of the group's day, with a model that repeats all it reads. */
  async function shown(see: number, given: readonly AccessHide[]) {
    await group()
    const hide = [...given]
    const { look, texts } = createLook({
      db,
      reader,
      model: () => Promise.resolve(model()),
      opensArea: () => true,
      worthJudging: () => true,
      wanted: () => undefined,
      terms: () => ({}),
      now: () => NOW,
    })
    const { items } = await look(
      { kind: "look", area: "texts", days: 2, limit: 1, topics: [] },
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
        items: [{ id: fact.id, part: zone, cap, hide }],
      },
      never
    )
    const [item] = answer.items
    if (item === undefined) throw new Error("no text")
    // As the gate does with it.
    const view = viewItem(
      { ...item, id: "x", length: 5_000 },
      { see, hide },
      {}
    )
    if (typeof view !== "object") throw new Error("no view")
    const said = (part: "who" | "about" | "text") =>
      maskedText(view[part] ?? [])
    return { who: said("who"), about: said("about"), text: said("text") }
  }

  const settings = ACCESS_DIAL.flatMap(({ name }, dial) => {
    const { see, hide } = dialLevel({ edition: 1, dial }, "texts", "claude")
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
      if (see > 29) expect(all.text).toContain("said yes")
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
              [line("area:texts", 100 - see), line("group:kit", see)],
              [personGroup("kit", [SILENT])]
            )
          ),
        },
        {
          db,
          reader,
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
