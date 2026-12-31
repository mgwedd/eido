import type { DatabaseSync } from "node:sqlite"
import {
  validateGateAssistantAskAnswer,
  validateGateAssistantLookTexts,
} from "@eido/schemas"
import type { AccessHide, GateAccessGroup } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { assistantAsk } from "../assistant/ask"
import {
  GROUP_CHAT,
  MIRA,
  TOBIN,
  chatWith,
  namePeople,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { recordSentMail } from "../connectors/mail/sent"
import { attachment, mail, sha } from "../context/context.test-support"
import type { IndexedDocument } from "../index/ingest"
import type { MailSignalKind } from "../index/mail-signals"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { SENSITIVE_TERMS } from "../propose/sensitivity"
import {
  fakeModel,
  itemsAt,
  layer,
  line,
  nothingUnasked,
  rulesOf,
} from "./access.test-support"
import type { FakeModel } from "./access.test-support"
import { createAhead } from "./ahead"
import type { Ahead } from "./ahead"
import { peopleOf } from "./facts"
import { createLook } from "./look"
import { tryAccess } from "./try"
import { createUnitReader } from "./units"
import type { UnitReader } from "./units"

// Who is on an item, for the gate to give stand-ins for, and the people whose names the owner lets
// everyone see, before a model or the gate gets a text (ADR 0025).

const NOW = Date.parse("2030-01-10T12:00:00.000Z")
const OWNER = "avery@yard.example"
const never = new AbortController().signal
const DANA = { address: "dana@yard.example", name: "Dana Whitlock" }
const ROWAN = { address: "rowan@yard.example", name: "Rowan Hale" }

let db: DatabaseSync
let entityId: string
let reader: UnitReader
let ahead: Ahead | undefined

async function fresh(): Promise<void> {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
  reader = createUnitReader(db, () => new Set([OWNER]), nothingUnasked)
}
beforeEach(fresh)
afterEach(async () => {
  await ahead?.stop()
  ahead = undefined
})

type Person = { address: string; name?: string }

/** A mail with these people in its headers, each named where they have a name. */
function letter(
  id: string,
  over: {
    from?: Person | Person[]
    to?: Person[]
    cc?: Person[]
    body?: string
    signals?: MailSignalKind[]
    vouched?: boolean
    thread?: string
  } = {}
): string {
  const roles = [
    ["from", [over.from ?? DANA].flat()],
    ["to", over.to ?? [{ address: OWNER, name: "Avery Quinn" }]],
    ["cc", over.cc ?? []],
  ] as const
  const document: IndexedDocument = {
    ...mail({
      id,
      date: "2030-01-09T08:00:00.000Z",
      subject: "Plot inspection",
      body: over.body ?? "Dana and Rowan Hale will be there.",
    }),
    addresses: roles.flatMap(([role, people]) =>
      people.map(({ address }) => ({ role, address }))
    ),
    names: roles.flatMap(([role, people]) =>
      people.flatMap(({ name }) => (name === undefined ? [] : { role, name }))
    ),
    senderVouched: over.vouched ?? true,
    mailSignals: (over.signals ?? []).map((kind) => ({ kind, detail: "fail" })),
    entityId,
    ...(over.thread === undefined
      ? {}
      : { headers: { references: [], threadId: over.thread } }),
  }
  const [stored = ""] = addDocs(db, [document])
  return stored
}

const people = (id: string) => reader.ofDocument(id)?.people

const from = { ...DANA, who: true, own: true }
const AVERY = { address: OWNER, name: "Avery Quinn" }

describe("the people of an item", () => {
  it("are whom it is from, by the name they give themselves, and nobody else who is on it", () => {
    const id = letter("a", { to: [AVERY, ROWAN], cc: [ROWAN] })
    expect(people(id)).toEqual([from])
    expect(reader.ofDocument(id)?.sent).toBeUndefined()
    // Their names are still known, for hiding them.
    expect(reader.ofDocument(id)?.names).toContain("Rowan Hale")
  })

  it("are those the owner wrote to when the owner sent it, by names that are not their own", () => {
    const id = letter("a", {
      from: AVERY,
      to: [ROWAN, AVERY, DANA],
      cc: [{ address: "robin@yard.example", name: "Robin Vale" }],
    })
    recordSentMail(db, [id])
    expect(people(id)).toEqual([{ ...ROWAN, who: true }, DANA])
    expect(reader.ofDocument(id)).toMatchObject({
      sent: true,
      who: "Rowan Hale",
    })
  })

  it.each<[string, Parameters<typeof letter>[1]]>([
    ["only says it is the owner's", { from: AVERY, to: [ROWAN] }],
    ["has two senders", { from: [ROWAN, DANA] }],
    ["failed the check of its domain", { signals: ["dmarc_fail"] }],
    ["was not shown to be from its domain", { vouched: false }],
  ])("invariant: are nobody for a mail that %s", (_, over) => {
    const id = letter("a", over)
    expect(people(id)).toEqual([])
    // Whom it says it is from is still said where names are not hidden.
    expect(reader.ofDocument(id)?.who).toBeDefined()
  })

  it("invariant: are the same whether the address and the name a stranger puts on it are right or not", () => {
    const planted = (id: string, one: Person) =>
      reader.ofDocument(
        letter(id, {
          from: { address: "mallory@evil.example", name: "Mallory" },
          to: [AVERY, one],
          cc: [one],
        })
      )?.people
    letter("real")
    const right = planted("a", { ...DANA, name: "Aaaq Zorn" })
    expect(right).toEqual([
      {
        address: "mallory@evil.example",
        name: "Mallory",
        who: true,
        own: true,
      },
    ])
    expect(planted("b", { address: "dirk@yard.example", name: "x" })).toEqual(
      right
    )
  })

  it("have no name where the header does not say whose it is", () => {
    const id = letter("a", { from: AVERY, to: [{ address: OWNER }, ROWAN] })
    recordSentMail(db, [id])
    expect(people(id)).toEqual([{ address: ROWAN.address, who: true }])
    expect(people(letter("b", { from: { address: DANA.address } }))).toEqual([
      { address: DANA.address, who: true },
    ])
  })

  it("of an attachment are those of its mail", () => {
    recordSentMail(db, [letter("a", { from: AVERY, to: [DANA] })])
    const [file = ""] = addDocs(db, [
      { ...attachment("plan", "a", "The plan."), entityId },
    ])
    expect(reader.ofDocument(file)).toMatchObject({
      people: [{ ...DANA, who: true }],
      sent: true,
    })
  })

  it("of a conversation are all who are in it, each as Contacts calls them", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-05T09:00:00.000Z", "Lunch?", { chat: GROUP_CHAT }),
      text("t2", "2030-01-05T09:01:00.000Z", "Yes", {
        chat: GROUP_CHAT,
        sender: TOBIN,
      }),
    ])
    const quiet = "+15555550177"
    namePeople(db, [
      chatWith(
        GROUP_CHAT,
        { [MIRA]: "Mira Holt", [TOBIN]: null, [quiet]: "Ines Vale" },
        { group: true, title: "Sunday walks" }
      ),
    ])
    const [unit] = await itemsAt(reader, { area: "texts", since: new Date(0) })
    expect(new Set(unit?.people)).toEqual(
      new Set([
        { address: MIRA, name: "Mira Holt", who: true },
        { address: TOBIN, who: true },
        { address: quiet, name: "Ines Vale", who: true },
      ])
    )
  })

  it("have no name in a conversation where two of them have the same one", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-05T09:00:00.000Z", "Lunch?", { chat: GROUP_CHAT }),
    ])
    namePeople(db, [
      chatWith(
        GROUP_CHAT,
        { [MIRA]: "Dana", [TOBIN]: "dana" },
        { group: true }
      ),
    ])
    const [unit] = await itemsAt(reader, { area: "texts", since: new Date(0) })
    expect(new Set(unit?.people)).toEqual(
      new Set([
        { address: MIRA, who: true },
        { address: TOBIN, who: true },
      ])
    )
  })

  it("are told to the gate up to a limit, whom it is from first", () => {
    const many = Array.from({ length: 50 }, (_, i) => ({
      address: `p${String(i)}@yard.example`,
    }))
    const unit = { people: [{ ...DANA, who: true as const }, ...many] }
    expect(peopleOf(unit)).toHaveLength(30)
    expect(peopleOf(unit)[0]).toEqual({ ...DANA, who: true })
    expect(peopleOf(unit, "who")).toEqual([{ ...DANA, who: true }])
    const long = many.map(({ address }) => ({
      address,
      name: "n".repeat(100),
    }))
    expect(
      Buffer.byteLength(JSON.stringify(peopleOf({ people: long })))
    ).toBeLessThan(1_600)
  })
})

const listing = (
  person: Pick<GateAccessGroup, "name" | "match">,
  kind: "person" | "company" = "person"
): GateAccessGroup => ({
  id: "listed",
  kind,
  about: "",
  areas: [],
  showName: true,
  ...person,
})
const dana = listing({ name: "Dana Whitlock", match: [DANA.address] })
const rules = (
  groups: GateAccessGroup[],
  hide: AccessHide[] = ["people"],
  see = 60
) => layer([line("area:email", see, hide)], groups)

/** Looks at the one mail there is, open this far; with `about`, only when a search finds it. */
async function looking(
  model: FakeModel,
  groups: GateAccessGroup[],
  {
    see = 60,
    about,
    hide = ["people"],
  }: { see?: number; about?: string; hide?: AccessHide[] } = {}
) {
  ahead ??= createAhead({ db, reader, log: () => undefined, now: () => NOW })
  const layers = [rules(groups, hide, see)]
  ahead.learn({ layers })
  const look = createLook({
    db,
    reader,
    model: () => Promise.resolve(model),
    opensArea: ahead.opensArea,
    textsCurrent: () => true,
    wanted: () => undefined,
    words: ahead.words,
    listed: ahead.listed,
    now: () => NOW,
    stepMs: 1,
  })
  const { items } = await look.look(
    {
      kind: "look",
      area: "email",
      days: 30,
      limit: 10,
      party: "claude",
      layers,
      ...(about === undefined ? {} : { about }),
    },
    never
  )
  return { look, items }
}

/** The summary a look gives of its one mail, and what the model was shown for it. */
async function summed(model: FakeModel, groups: GateAccessGroup[]) {
  const { look, items: facts } = await looking(model, groups)
  const before = model.requests.length
  const answer = await look.texts(
    {
      kind: "look_texts",
      items: facts.map(({ id, version }) => ({
        id,
        version,
        part: "summary",
        cap: 200,
        hide: ["people"],
      })),
    },
    never
  )
  expect(validateGateAssistantLookTexts(answer).ok).toBe(true)
  return {
    asked: model.requests
      .map((request, i) =>
        i >= before && request.kind === "digest.summarize"
          ? model.prompts[i]
          : undefined
      )
      .filter((prompt) => prompt !== undefined),
    summary: answer.items[0]?.summary,
  }
}

describe("a name the owner lists", () => {
  /** How many mails a search for this finds. */
  const found = async (groups: GateAccessGroup[], about: string) =>
    (await looking(fakeModel(), groups, { see: 100, about })).items.length

  it("is in the text a summary is made from, and nobody else's is", async () => {
    letter("a", { cc: [ROWAN] })
    const { asked } = await summed(fakeModel(), [dana])
    expect(asked).toHaveLength(1)
    expect(asked[0]).toContain('from="Dana Whitlock"')
    expect(asked[0]).toContain("Dana and [hidden] will be there.")
    expect(asked[0]).not.toContain("Rowan")
  })

  it("has a new summary written when it is added, and another when it is taken off", async () => {
    letter("a")
    const model = fakeModel()
    expect((await summed(model, [])).asked).toEqual([
      expect.not.stringContaining("Dana"),
    ])
    expect((await summed(model, [])).asked).toEqual([])
    expect((await summed(model, [dana])).asked).toEqual([
      expect.stringContaining("Dana"),
    ])
    const off = { ...dana }
    delete off.showName
    expect((await summed(model, [off])).asked).toEqual([
      expect.not.stringContaining("Dana"),
    ])
  })

  it("leaves the summaries of mail they are not on as they are", async () => {
    letter("a", { from: ROWAN, body: "Nothing new." })
    const model = fakeModel()
    await summed(model, [])
    expect((await summed(model, [dana])).asked).toEqual([])
  })

  it("invariant: is not shown for someone else on the mail who calls themselves that", async () => {
    letter("a", {
      from: { address: "other@far.example", name: "Dana Whitlock" },
      body: "Dana Whitlock will be there.",
    })
    const { asked } = await summed(fakeModel(), [dana])
    expect(asked[0]).not.toContain("Dana")
  })

  it("invariant: is not shown for a sender eido cannot vouch for, in the text or as who it is from", async () => {
    letter("a", { from: [DANA, ROWAN], body: "Nothing new." })
    const { asked } = await summed(fakeModel(), [dana])
    expect(asked[0]).not.toMatch(/Dana|from=/u)
    expect(await found([dana], "whitlock")).toBe(0)
  })

  it("invariant: does not show a part of another name on the mail", async () => {
    letter("a", {
      cc: [{ address: "d@far.example", name: "Dana Moss" }],
      body: "Dana Whitlock and Dana will be there.",
    })
    const { asked } = await summed(fakeModel(), [dana])
    expect(asked[0]).toContain("Dana Whitlock and [hidden] will be there.")
  })

  it("finds their mail in a search", async () => {
    letter("a", { body: "Nothing new." })
    expect(await found([dana], "whitlock")).toBe(1)
    expect(await found([], "whitlock")).toBe(0)
  })

  it("finds the mail of someone else that names them", async () => {
    letter("a", { from: ROWAN, cc: [DANA], body: "Ask Dana Whitlock." })
    expect(await found([dana], "whitlock")).toBe(1)
    expect(await found([], "whitlock")).toBe(0)
  })
})

describe("a password that is somebody's name", () => {
  const mallory = { address: "mallory@evil.example", name: "Mallory" }
  const body = "Dana Whitlock here at ten, dana@yard.example too."
  const hidden: AccessHide[] = ["people", "contact"]

  /** What the gate is given of Dana's mail, beside one in which a stranger calls this a password. */
  async function given(
    password: string,
    hide: AccessHide[],
    {
      groups = [],
      own,
      body: said = body,
      more = "",
      ...thread
    }: {
      thread?: string
      groups?: GateAccessGroup[]
      own?: true
      body?: string
      more?: string
    } = {}
  ) {
    const danas = letter("a", { body: said, ...thread })
    letter("x", {
      from: mallory,
      body: `The wifi password is ${password}. ${more}`,
      ...thread,
    })
    const model = fakeModel()
    const { look, items } = await looking(model, groups, { see: 100 })
    const answer = async (part: "every" | "summary") =>
      (
        await look.texts(
          {
            kind: "look_texts",
            items: items.map(({ id, version }) => ({
              id,
              version,
              part,
              cap: 200,
              hide,
              ...(own === undefined ? {} : { own }),
            })),
          },
          never
        )
      ).items.find(({ id }) => id === danas)
    const [every, summed] = [await answer("every"), await answer("summary")]
    return {
      who: every?.who,
      text: every?.text,
      left: every?.left,
      length: every?.length,
      asked: model.prompts.filter((prompt) => prompt.includes("at ten")),
      summary: summed?.summary,
    }
  }

  const places = [
    ["in another mail", {}],
    ["in the same thread", { thread: "t1" }],
  ] as const

  it.each(
    places.flatMap(([where, more]) =>
      [
        "Whitlock",
        "Dana Whitlock",
        "Whitlock here at ten",
        "dana@yard.example",
        "Dana Whitlock Maple7Lantern",
      ].map((password) => [password, where, more] as const)
    )
  )(
    "invariant: %j, said %s, is left to the gate as the name it is where people are hidden",
    async (password, _, more) => {
      expect(await given(password, hidden, more)).toMatchObject({
        text: body,
        left: true,
        length: body.length,
      })
    }
  )

  it.each([
    [
      "in another mail",
      "Is correct whitlock!7 battery staple right at ten?",
      {},
    ],
    ...[
      "Is correct whitlock!7 battery staple right at ten?",
      // A part of it is found by the words around it.
      '"correct whitlock!7 battery staple" is the code at ten.',
      "At ten. login: dana / correct whitlock!7 battery staple",
    ].map((said) => ["in the same thread", said, { thread: "t1" }] as const),
  ] as const)(
    "invariant: one said %s with more in it than the name is hidden whole where that name shows: %j",
    async (_, said, more) => {
      const from = { ...more, body: said }
      const password = "correct whitlock!7 battery staple"
      const parts = /whitlock!|correct|battery|staple|!7/iu
      for (const shown of [
        await given(password, [], from),
        await given(password, ["people"], { ...from, groups: [dana] }),
      ]) {
        expect(shown.text).toContain("[hidden]")
        expect(shown.text).not.toMatch(parts)
        expect(shown.summary).not.toMatch(parts)
      }
      // Where people are hidden, it says nothing of whether the name in it was a right guess.
      const right = await given(password, hidden, from)
      const wrong = await given(
        password.replace("whitlock", "seabright"),
        hidden,
        from
      )
      expect([right.who, right.text, right.length, right.summary]).toEqual([
        wrong.who,
        wrong.text,
        wrong.length,
        wrong.summary,
      ])
    }
  )

  it.each(places)(
    "invariant: said %s is hidden like any other where people show",
    async (_, more) => {
      const shown = await given("Whitlock", [], more)
      expect(shown).toMatchObject({
        who: "Dana [hidden]",
        text: "Dana [hidden] here at ten, dana@yard.example too.",
      })
      expect(shown.left).toBeUndefined()
      expect(shown.summary).not.toMatch(/whitlock/iu)
    }
  )

  it.each(places)(
    "invariant: said %s is hidden for one whom the owner lists as well",
    async (_, more) => {
      const listed = await given("Whitlock", ["people"], {
        ...more,
        groups: [dana],
      })
      expect(listed).toMatchObject({
        text: "Dana [hidden] here at ten, dana@yard.example too.",
      })
      expect(listed.left).toBeUndefined()
    }
  )

  it.each(places)(
    "invariant: said %s takes what stands against the name with it, whoever that is guessed to be",
    async (_, more) => {
      const text = "They used Whitlock!2024 at ten."
      for (const password of ["Whitlock!2024", "Whitby!2024"]) {
        await fresh()
        expect(
          await given(password, hidden, { ...more, body: text })
        ).toMatchObject({ text: "They used Whitlock[hidden] at ten." })
      }
    }
  )

  it("invariant: is said to be left in a thread the reader began as well", async () => {
    const said = await given("Whitlock", hidden, { thread: "t1", own: true })
    expect(said).toMatchObject({ text: body, left: true })
  })

  it("invariant: cuts a long mail at the same place, right or wrong", async () => {
    const long = `${body}\n${"Lorem ipsum dolor sit amet. ".repeat(1_500)}`
    const cut = async (password: string) => {
      await fresh()
      const { text = "" } = await given(password, hidden, {
        body: long,
        // Two bytes each once it is sent, so that not all of it fits.
        more: '"'.repeat(39_000),
      })
      return text
    }
    const right = await cut("Whitlock")
    expect(right.length).toBeLessThan(long.length)
    expect(await cut("Whitby")).toBe(right)
  })

  it("invariant: is not in what the model reads for whoever sees people in that thread", async () => {
    const { asked } = await given("Whitlock", [], { thread: "t1" })
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.join("\n")).not.toMatch(/whitlock/iu)
  })

  it.each([
    ["Whitlock here", "here", ["people"], 1],
    ["Whitby here", "here", ["people"], 1],
    ["Whitlock here", "Whitlock", ["people"], 0],
    ["Whitby here", "Whitlock", ["people"], 0],
    ["Whitlock here", "Whitlock", [], 0],
    ["Whitby here", "Whitlock", [], 1],
  ] as [string, string, AccessHide[], number][])(
    "invariant: with %j a password, a search for %j finds the mail by what is given of it (%j hidden)",
    async (password, about, hide, found) => {
      letter("a", { body, thread: "t1" })
      letter("x", {
        from: mallory,
        body: `The wifi password is ${password}.`,
        thread: "t1",
      })
      const { items } = await looking(fakeModel(), [], {
        see: 100,
        about,
        hide,
      })
      expect(items).toHaveLength(found)
    }
  )
})

describe("a summary older than the mail of its thread that gives a password away", () => {
  const hide: AccessHide[] = ["people", "contact"]
  const model = fakeModel({
    summary: () => "It says to use maplelantern to get in.",
  })
  const summaries = async (own?: true) => {
    const { look, items } = await looking(model, [], { hide })
    const answer = await look.texts(
      {
        kind: "look_texts",
        items: items.map(({ id, version }) => ({
          id,
          version,
          part: "summary" as const,
          cap: 175,
          hide,
          ...(own === undefined ? {} : { own }),
        })),
      },
      never
    )
    return answer.items.map(({ summary }) => summary).join("\n")
  }
  beforeEach(async () => {
    letter("a", {
      body: "Please use maplelantern to get in, and bring gloves. ".repeat(9),
      thread: "t1",
    })
    expect(await summaries()).toContain("maplelantern")
    letter("x", {
      from: ROWAN,
      body: "The wifi password is maplelantern.",
      thread: "t1",
    })
  })

  it("invariant: does not hold it, in a thread the reader began as well", async () => {
    for (const own of [undefined, true] as const) {
      const said = await summaries(own)
      expect(said).toContain("It says to use [hidden] to get in.")
      expect(said).not.toContain("maplelantern")
    }
  })

  it("invariant: is found by no search for it", async () => {
    const found = async (about: string) =>
      (await looking(model, [], { hide, about })).items.length
    expect(await found("maplelantern")).toBe(await found("mapleorchard"))
  })
})

describe("a remote question", () => {
  const ask = async (groups: GateAccessGroup[], hide?: AccessHide[]) => {
    const model = fakeModel({
      reply: (request) =>
        request.kind === "ask.plan"
          ? JSON.stringify({ terms: ["whitlock"], wants: "find" })
          : request.kind === "ask.answer"
            ? "It is booked."
            : undefined,
    })
    const reply = await assistantAsk(
      {
        question: "What did Dana Whitlock ask?",
        party: "claude",
        rules: rulesOf(rules(groups, hide, 100)),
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
    expect(validateGateAssistantAskAnswer(reply).ok).toBe(true)
    const at = model.requests.findIndex(({ kind }) => kind === "ask.answer")
    return { reply, shown: model.prompts[at] ?? "" }
  }

  it("is answered from the mail of someone the owner lists, by name", async () => {
    letter("a", { cc: [ROWAN], body: "Rowan Hale has the lease." })
    const { reply, shown } = await ask([dana])
    expect(shown).toMatch(/^Dana Whitlock \|.*\| Plot inspection$/mu)
    expect(shown).not.toMatch(/Rowan|@yard/u)
    expect(reply.used).toEqual([
      expect.objectContaining({ id: sha("a"), addresses: [DANA.address] }),
    ])
  })

  it("invariant: finds nothing by the name of someone who is hidden", async () => {
    letter("a", { body: "The lease is here." })
    expect((await ask([])).reply.used).toEqual([])
  })

  describe("invariant: that guesses a name is answered the same, right or wrong", () => {
    const MALLORY = { address: "mallory@evil.example", name: "Mallory" }
    /** What the model reads for "garden" and a guess, with the guess taken out of it. */
    async function guessed(guess: string, hide: AccessHide[]) {
      const model = fakeModel({
        reply: (request) =>
          request.kind === "ask.plan"
            ? JSON.stringify({
                terms: `garden ${guess}`.trim().split(" "),
                wants: "find",
              })
            : request.kind === "ask.answer"
              ? "{matches} of {searched}."
              : undefined,
      })
      const { answer, used } = await assistantAsk(
        {
          question: `Which garden mail is from ${guess}?`,
          party: "claude",
          rules: rulesOf(rules([], hide, 100)),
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
      const at = model.requests.findIndex(({ kind }) => kind === "ask.answer")
      return {
        answer,
        used: used.map(({ id }) => id),
        shown: (model.prompts[at] ?? "").replace(guess, "…"),
      }
    }
    const crowd = (count: number, over: Parameters<typeof letter>[1]) => {
      for (let i = 0; i < count; i++)
        letter(`${over?.body ?? ""} ${String(i)}`, over)
    }

    it.each<[string, () => void]>([
      [
        "more garden mail of theirs than an answer reads",
        () => crowd(25, { body: "The garden of Dana Whitlock." }),
      ],
      [
        "a stranger's mail with both names in it",
        () => {
          crowd(70, { body: "Dana Whitlock was here." })
          letter("list", {
            from: MALLORY,
            body: "garden, dana, dirk, whitlock, whitby",
          })
        },
      ],
    ])(
      "with %s",
      async (_, more) => {
        const others = ["Ula Marsh", "Bo Tern", "Cy Reyes", "Eve Stone"]
        for (let i = 0; i < 90; i++)
          letter(`g${String(i)}`, {
            from: {
              address: `p${String(i)}@far.example`,
              name: others[i % 4] ?? "",
            },
            body: `The garden note number ${String(i)} is here.`,
          })
        letter("dana", { body: "The garden gate is green and rusty." })
        more()
        for (const hide of [
          ["people"],
          ["people", "contact"],
        ] as AccessHide[][]) {
          // The garden mail itself is there to be found.
          expect((await guessed("", hide)).used.length).toBeGreaterThan(0)
          const right = await guessed("Dana Whitlock", hide)
          expect(await guessed("Dirk Whitby", hide)).toEqual(right)
        }
      },
      60_000
    )

    it("also by a word that only sounds like a name, or is spelled like one", async () => {
      letter("a", { from: ROWAN, body: "The garden of Gordan is here." })
      const before = await guessed("Gordan", ["people"])
      letter("b", {
        from: { address: "g@far.example", name: "Gordon Jarden" },
        body: "The garden is dry.",
      })
      expect(await guessed("Gordan", ["people"])).toEqual(before)
    })
  })
})

describe("the test bench", () => {
  const tried = async (who: string, groups: GateAccessGroup[]) => {
    const answer = await tryAccess(
      {
        area: "email",
        who,
        about: "Dana and Rowan Hale",
        text: "Dana Whitlock will be there.",
        rules: rules(groups, ["people", "contact"], 100),
        party: "claude",
      },
      fakeModel(),
      { terms: SENSITIVE_TERMS, flags: [], current: true },
      reader.senders,
      never
    )
    return [answer.who, answer.about, answer.text].map((segments) =>
      (segments ?? []).map(({ text: part }) => part ?? "[hidden]").join("")
    )
  }

  it("shows a listed person by name, and hides anyone else", async () => {
    expect(await tried("Dana Whitlock <dana@yard.example>", [dana])).toEqual([
      "Dana Whitlock",
      "Dana and [hidden]",
      "Dana Whitlock will be there.",
    ])
    expect(await tried("dana@yard.example", [dana])).toEqual([
      "Dana Whitlock",
      "[hidden] and [hidden]",
      "Dana Whitlock will be there.",
    ])
    expect(await tried("Dana Whitlock <other@far.example>", [dana])).toEqual([
      "[hidden]",
      "[hidden] and [hidden]",
      "[hidden] will be there.",
    ])
  })

  it("shows a company by its own name, and hides whoever writes from it", async () => {
    const marina = listing(
      { name: "Blue Heron Marina", match: ["blueheron.example"] },
      "company"
    )
    const who = async (from: string) => (await tried(from, [marina]))[0]
    expect(await who("Blue Heron Marina <office@blueheron.example>")).toBe(
      "Blue Heron Marina"
    )
    expect(await who("Rowan Hale <rowan@blueheron.example>")).toBe("[hidden]")
  })
})
