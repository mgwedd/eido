import type { DatabaseSync } from "node:sqlite"
import { textKey } from "@eido/schemas"
import type { AccessHide, GateAccessGroup } from "@eido/schemas"
import { beforeEach, describe, expect, it } from "vitest"
import { assistantAsk } from "../assistant/ask"
import {
  MIRA,
  MIRA_CHAT,
  TOBIN_CHAT,
  nameMira,
  own,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { sha256Hex } from "../digest/fingerprint"
import { ledgerFixture } from "../ledger/ledger.test-support"
import {
  fakeModel,
  itemsAt,
  layer,
  line,
  nothingUnasked,
  personGroup,
  rulesOf,
} from "./access.test-support"
import { createLook } from "./look"
import { createUnitReader } from "./units"
import type { UnitReader, WrittenTexts } from "./units"

// An agent may write a guess at a hidden name in a text it proposes, and read the conversation later
// (ADR 0025). Nothing it is given then may tell whether the guess was right.

const NOW = Date.parse("2030-01-10T12:00:00.000Z")
const SENT = "2030-01-10T09:01:00.000Z"
const HIDE: AccessHide[] = ["people", "contact"]
const never = new AbortController().signal

let db: DatabaseSync
let entityId: string
let reader: UnitReader
let agents: WrittenTexts

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  agents = []
  reader = createUnitReader(
    db,
    () => new Set(),
    nothingUnasked,
    () => agents
  )
})

const written = (
  body: string,
  { at = SENT, chat = MIRA_CHAT } = {}
): WrittenTexts[number] => ({
  key: sha256Hex(textKey(chat, body) ?? ""),
  at,
})

/** A day on which an agent sent `body`. */
async function day(body: string) {
  await syncTexts(db, entityId, [
    text("t1", "2030-01-10T09:00:00.000Z", "Lunch at the harbor?"),
    own("t2", SENT, body),
    text("t3", "2030-01-10T09:02:00.000Z", "Yes, at noon"),
  ])
  nameMira(db)
}

const saidOn = async () =>
  (await itemsAt(reader, { area: "texts", since: new Date(0) }))[0]

/** All that an agent is given of the day, by a look, a search and a question. */
async function given(guess: string, groups: GateAccessGroup[] = []) {
  const layers = [layer([line("area:texts", 100, HIDE)], groups)]
  const model = fakeModel({
    summary: (item) => item,
    reply: (request) =>
      request.kind === "ask.plan"
        ? JSON.stringify({ terms: guess.split(" "), wants: "find" })
        : request.kind === "ask.answer"
          ? "{matches} of {searched}."
          : undefined,
  })
  const { look, texts } = createLook({
    db,
    reader,
    model: () => Promise.resolve(model),
    opensArea: () => true,
    textsCurrent: () => true,
    wanted: () => undefined,
    words: () => ({ terms: {}, flags: [] }),
    listed: () => ({ shown: [] }),
    now: () => NOW,
    stepMs: 1,
  })
  const job = {
    kind: "look",
    area: "texts",
    days: 30,
    limit: 10,
    party: "claude",
    layers,
  } as const
  const found = await look({ ...job, about: guess }, never)
  const { items } = await look(job, never)
  const every = await texts(
    {
      kind: "look_texts",
      items: items.map(({ id, version }) => ({
        id,
        version,
        part: "every",
        cap: 0,
        hide: HIDE,
      })),
    },
    never
  )
  const answer = await assistantAsk(
    {
      question: `Is ${guess} in it?`,
      party: "claude",
      rules: rulesOf(...layers),
    },
    {
      db,
      reader,
      textsCurrent: () => true,
      model,
      queue: model.queue,
      budgetTokens: 3_000,
      stepMs: 1,
      timezone: "Etc/UTC",
    }
  )
  return {
    found: found.items.length,
    texts: every.items.map((item) => item.text),
    length: items.map(({ length }) => length),
    answer: answer.answer,
  }
}

describe("invariant: a text an agent wrote", () => {
  it("reads back the same whether the name in it is right or wrong", async () => {
    const guesses = [
      "mira holt",
      "dora vane",
      "Mira Holt",
      MIRA,
      "+15555550188",
    ]
    const all: unknown[] = []
    for (const guess of guesses) {
      const fixture = await ledgerFixture()
      db = fixture.db
      entityId = fixture.property.id
      reader = createUnitReader(
        db,
        () => new Set(),
        nothingUnasked,
        () => agents
      )
      const body = `is this ${guess} still?`
      agents = [written(body)]
      await day(body)
      all.push(await given(guess))
    }
    expect(all).toEqual(all.map(() => all[0]))
    expect(all[0]).toMatchObject({
      found: 0,
      texts: [
        "Mira Holt: Lunch at the harbor?\nOwner: [hidden]\nMira Holt: Yes, at noon",
      ],
    })
  })

  it("is known however Messages stores its spaces and quotes, and gives away no password", async () => {
    agents = [written("It's the wifi password: dana7731!\nok?")]
    await day("It\u2019s the wifi  password: dana7731!  ok?")
    const unit = await saidOn()
    expect(unit?.text).toContain("Owner: [hidden]\n")
    expect(unit === undefined ? [] : reader.passwordsOf(unit)).toEqual([])
  })

  it("is another version of the day once the gate names it", async () => {
    await day("see you")
    const before = await saidOn()
    expect(before?.text).toContain("Owner: see you")
    agents = [written("see you")]
    const after = await saidOn()
    expect(after?.text).toContain("Owner: [hidden]")
    expect(after?.version).not.toBe(before?.version)
  })

  it.each([
    ["in another conversation", { chat: TOBIN_CHAT }],
    ["long before it was sent", { at: "2030-01-10T09:30:00.000Z" }],
    ["long after", { at: "2030-01-08T09:00:00.000Z" }],
  ])("leaves the owner's same words %s as they are", async (_, over) => {
    agents = [written("see you", over)]
    await day("see you")
    expect((await saidOn())?.text).toContain("Owner: see you")
  })

  it("is hidden in a reaction that quotes it, and in one whose quote was cut short", async () => {
    agents = [written("is this mira still?")]
    const said = async (body: string) => {
      await syncTexts(db, entityId, [
        text("r1", "2030-01-13T09:00:00.000Z", body, { rowid: 90 }),
      ])
      nameMira(db)
      return (await saidOn())?.text
    }
    await day("is this mira still?")
    expect(await said("Liked \u201cis this mira still?\u201d")).toBe(
      "Mira Holt: [hidden]"
    )
    expect(await said("Reacted \u2764 to \u201cis this\u2026\u201d")).toBe(
      "Mira Holt: [hidden]"
    )
    expect(await said("Liked \u201csee you\u201d")).toBe(
      "Mira Holt: Liked \u201csee you\u201d"
    )
  })

  it("is hidden in the person's other conversation too, and when it is only a sign", async () => {
    agents = [
      written("see you", { chat: MIRA_CHAT.replace(/^[^;]+/u, "SMS") }),
      written("\u{1f984}"),
    ]
    await day("see you")
    expect((await saidOn())?.text).toContain("Owner: [hidden]")
    await syncTexts(db, entityId, [own("t2", SENT, "\u{1f984}", { rowid: 91 })])
    expect((await saidOn())?.text).toContain("Owner: [hidden]")
  })

  it("leaves what somebody else wrote as it is", async () => {
    agents = [written("Yes, at noon")]
    await day("see you")
    expect((await saidOn())?.text).toContain("Mira Holt: Yes, at noon")
  })
})

describe("a question about texts", () => {
  it("finds a listed person by the name the owner lets everyone see", async () => {
    await day("see you")
    const listed = {
      ...personGroup("mira", [MIRA]),
      name: "Mira Holt",
      showName: true as const,
    }
    expect((await given("holt", [listed])).answer).toBe("3 of 3.")
    expect((await given("holt")).answer).not.toBe("3 of 3.")
  })
})
