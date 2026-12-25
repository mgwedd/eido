import type { DatabaseSync } from "node:sqlite"
import type { GateAccessRules } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { assistantAsk } from "../assistant/ask"
import {
  MIRA,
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
let reader: UnitReader
let ahead: Ahead | undefined

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  reader = createUnitReader(db, () => new Set(), nothingUnasked)
  await syncTexts(db, fixture.property.id, [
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
    wanted: ahead.want,
    words: ahead.words,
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
    { terms: {}, flags: [] },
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
      wanted: () => undefined,
      words: () => ({ terms: SENSITIVE_TERMS, flags: [] }),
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
