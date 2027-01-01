import type { DatabaseSync } from "node:sqlite"
import { validateGateAssistantAskAnswer } from "@eido/schemas"
import type { AccessHide, GateAssistantApart } from "@eido/schemas"
import { beforeEach, describe, expect, it } from "vitest"
import { assistantAsk } from "../assistant/ask"
import {
  GROUP_CHAT,
  MIRA,
  TOBIN,
  TOBIN_CHAT,
  chatWith,
  nameMira,
  namePeople,
  own as ownText,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import {
  attachment,
  indexEvents,
  indexTodos,
  mail,
  sha,
} from "../context/context.test-support"
import type { EventSpec, MailSpec } from "../context/context.test-support"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import {
  fakeModel,
  layer,
  line,
  nothingUnasked,
  personGroup,
  rulesOf,
  topicGroup,
} from "./access.test-support"
import type { Answers, FakeModel } from "./access.test-support"
import { judgeUnit } from "./model"
import type { AccessRules } from "./rules"
import { createAskSources } from "./sources"
import type { AccessTopic } from "./topics"
import { createUnitReader } from "./units"
import type { PlacedUnit } from "./units"

let db: DatabaseSync
let entityId: string

beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})

const letters = (...specs: (Partial<MailSpec> & { id: string })[]): void => {
  addDocs(
    db,
    specs.map((spec) => ({
      ...mail({
        date: "2030-01-05T08:00:00.000Z",
        subject: `Note ${spec.id}`,
        body: "The inspection is booked.",
        ...spec,
      }),
      entityId,
    }))
  )
}

const plan = (terms: string[], wants = "find") =>
  JSON.stringify({ terms, wants })

/** Plans a search for `terms`, judges as `answers` says, and answers with what it was shown. */
function modelFor(
  terms: string[],
  answers: Answers = {},
  answer: (prompt: string) => string = () => "It is booked."
): FakeModel {
  return fakeModel({
    ...answers,
    reply: (request, prompt) =>
      request.kind === "ask.plan"
        ? plan(terms)
        : request.kind === "ask.answer"
          ? answer(prompt)
          : answers.reply?.(request, prompt),
  })
}

type Wanted = { unit: PlacedUnit; topics: readonly AccessTopic[] }

const ask = (
  model: FakeModel,
  rules: AccessRules,
  party = "claude",
  {
    wanted = [],
    apart,
    timezone = "Etc/UTC",
  }: {
    wanted?: Wanted[]
    apart?: GateAssistantApart
    timezone?: string
  } = {}
) =>
  assistantAsk(
    { question: "What about the inspection?", party, rules, apart },
    {
      db,
      reader: createUnitReader(db, () => new Set(), nothingUnasked),
      textsCurrent: () => true,
      model,
      queue: model.queue,
      timezone,
      budgetTokens: 3_000,
      stepMs: 1,
      wanted: (unit, topics) => wanted.push({ unit, topics }),
    }
  )

/** Asks again once whatever the first question found unjudged was judged in the background. */
async function askAgain(model: FakeModel, rules: AccessRules) {
  const wanted: Wanted[] = []
  await ask(model, rules, "claude", { wanted })
  const reader = createUnitReader(db, () => new Set(), nothingUnasked)
  for (const { unit, topics } of wanted) {
    const read = reader.read(unit.ref)
    if (read === undefined) throw new Error("expected the item")
    await judgeUnit({ db, client: model.client, model }, read, topics)
  }
  const judged = model.judged()
  model.requests.length = 0
  model.prompts.length = 0
  return { reply: await ask(model, rules), judged }
}

/** What the model was shown to answer from. */
const shown = (model: FakeModel): string =>
  model.prompts[
    model.requests.findIndex((request) => request.kind === "ask.answer")
  ] ?? ""

const every = (hide: AccessHide[] = []) => line("area:email", 100, hide)

describe("a remote question", () => {
  it("names what the answer drew on, as facts", async () => {
    letters({ id: "a", from: "Cleo Varn" })
    const reply = await ask(modelFor(["inspection"]), rulesOf(layer([every()])))
    expect(validateGateAssistantAskAnswer(reply).ok).toBe(true)
    expect(reply.used).toEqual([
      {
        area: "email",
        id: sha("a"),
        addresses: ["cleo.varn@example.invalid"],
        others: ["bram.oster@example.invalid"],
        matches: { topics: [], unjudged: [] },
        sensitive: true,
        length: 25,
        titled: "Note a",
        changed: "2030-01-05T08:00:00.000Z",
      },
    ])
    // Whose mail it is goes in the addresses, and no name goes to the gate, which hides none for it.
    expect(JSON.stringify(reply.used)).not.toMatch(/"names"|"people"/u)
  })

  it("invariant: draws on nothing the reader wrote by stand-in, whatever is hidden", async () => {
    letters(
      { id: "a", subject: "Re: Fence panel, Dana Whitlock" },
      { id: "b", subject: "The fence" }
    )
    const writtenAt = (since: string) => ({
      items: [],
      titled: [
        { area: "email" as const, between: ["Fence panel, ", ""], since },
      ],
    })
    const apart = writtenAt("2030-01-04T08:00:00.000Z")
    const drawn = async (hide: AccessHide[], use?: typeof apart) => {
      const model = modelFor(["inspection"])
      const { used } = await ask(
        model,
        rulesOf(layer([every(hide)])),
        "claude",
        use === undefined ? {} : { apart: use }
      )
      return {
        used: used.map(({ id }) => id).sort(),
        read: model.prompts.some((prompt) => prompt.includes("panel")),
      }
    }
    const [a, b] = [sha("a"), sha("b")]
    expect(await drawn([])).toEqual({ used: [a, b].sort(), read: true })
    expect(await drawn([], apart)).toEqual({ used: [b], read: false })
    expect(await drawn(["people"], apart)).toEqual({ used: [b], read: false })
    // Long before the reader wrote its own, so it is another one.
    expect(await drawn([], writtenAt("2030-02-01T08:00:00.000Z"))).toEqual({
      used: [a, b].sort(),
      read: true,
    })
  })

  it("invariant: never reads a source the rules close, in its answer, its count or its facts", async () => {
    letters({ id: "a" })
    await syncTexts(db, entityId, [
      text("t1", "2030-01-05T09:00:00.000Z", "The inspection found a biopsy"),
    ])
    const model = modelFor(
      ["inspection"],
      {},
      () => "Found {matches} of {searched}."
    )
    const reply = await ask(model, rulesOf(layer([every()])))
    expect(reply.answer).toBe("Found 1 of 1.")
    expect(reply.used.map(({ area }) => area)).toEqual(["email"])
    expect(model.prompts.join("\n")).not.toContain("biopsy")
    // The same question once texts are open does read them.
    const open = modelFor(
      ["inspection"],
      {},
      () => "Found {matches} of {searched}."
    )
    const both = await ask(
      open,
      rulesOf(layer([every(), line("area:texts", 100)]))
    )
    expect(both.answer).toBe("Found 2 of 2.")
    expect(shown(open)).toContain("biopsy")
    expect(both.used.find(({ area }) => area === "texts")?.addresses).toEqual([
      MIRA,
    ])
  })

  it("invariant: draws on no attachment of a mail whose subject is private by the owner's words", async () => {
    letters(
      { id: "a", subject: "Your divorce", body: "See the scan." },
      { id: "b", subject: "The plot", body: "See the scan." }
    )
    addDocs(
      db,
      ["a", "b"].map((id) => ({
        ...attachment(`scan-${id}`, id, `The inspection of ${id} is booked.`),
        entityId,
      }))
    )
    const model = modelFor(["inspection"], { topic: () => 0.01 })
    const { reply } = await askAgain(
      model,
      rulesOf(layer([every(["sensitive"])]))
    )
    expect(reply.used).toMatchObject([
      { id: sha("scan-b"), partOf: sha("b"), sensitive: false },
    ])
    expect(shown(model)).not.toContain("inspection of a")
  })

  it.each([
    ["nothing is open", layer([])],
    ["only who and when is", layer([line("area:email", 20)])],
    [
      "it is open to someone else",
      layer([line("area:email", 100, [], "other")]),
    ],
  ])("answers no match without asking the model when %s", async (_, rules) => {
    letters({ id: "a" })
    const model = modelFor(["inspection"])
    expect(await ask(model, rulesOf(rules))).toEqual({
      status: "no_match",
      answer: "",
      used: [],
    })
    expect(model.requests).toEqual([])
  })

  it("invariant: what the owner closed since the last signature closes it here too", async () => {
    letters({ id: "a" })
    const model = modelFor(["inspection"])
    expect(
      await ask(
        model,
        rulesOf(layer([every()]), layer([line("area:email", 0)]))
      )
    ).toMatchObject({ status: "no_match" })
  })

  it("leaves out a person's mail, and says nothing of it", async () => {
    letters(
      { id: "a", from: "Cleo Varn", body: "The inspection is off." },
      { id: "b", body: "The inspection is on." }
    )
    const model = modelFor(["inspection"], {}, () => "{matches}")
    const reply = await ask(
      model,
      rulesOf(
        layer(
          [every(), line("group:cleo", 0)],
          [personGroup("cleo", ["cleo.varn@example.invalid"])]
        )
      )
    )
    expect(reply.answer).toBe("1")
    expect(shown(model)).not.toContain("The inspection is off")
  })

  const closedTopic = rulesOf(
    layer(
      [every(), line("group:health", 0)],
      [topicGroup("health", "Health", ["email"])]
    )
  )

  it("asks the model only about topics with a line to this party, and leaves those mails out", async () => {
    letters(
      { id: "a", body: "The inspection of my knee." },
      { id: "b", body: "The inspection of the plot." }
    )
    const model = modelFor(["inspection"], {
      topic: (_, item) => (item.includes("knee") ? 0.95 : 0.02),
    })
    // Nothing is judged yet, so both count as being about it.
    expect(await ask(model, closedTopic)).toMatchObject({ status: "no_match" })
    const { reply, judged } = await askAgain(model, closedTopic)
    expect(reply.used).toMatchObject([
      { id: sha("b"), matches: { topics: [{ group: "health", sure: 2 }] } },
    ])
    expect(shown(model)).not.toContain("knee")
    expect(judged).toBe(2)
  })

  it("invariant: a mail that could not be judged is closed by a topic, never opened by one", async () => {
    letters({ id: "a" })
    const odd: Answers = {
      reply: (request) =>
        request.includeTokenProbabilities === true
          ? "yes, all of it"
          : undefined,
    }
    expect(
      await askAgain(modelFor(["inspection"], odd), closedTopic)
    ).toMatchObject({ reply: { status: "no_match" } })
    const opening = rulesOf(
      layer(
        [line("area:email", 0), line("group:health", 100)],
        [topicGroup("health", "Health", ["email"])]
      )
    )
    expect(
      await askAgain(modelFor(["inspection"], odd), opening)
    ).toMatchObject({ reply: { status: "no_match" } })
    expect(
      await askAgain(modelFor(["inspection"], { topic: () => 0.9 }), opening)
    ).toMatchObject({ reply: { status: "answered" } })
  })

  it("leaves a sensitive mail out only while sensitive subjects are hidden", async () => {
    letters({ id: "a" })
    const reply = async (topic: number, hide: AccessHide[]) =>
      (
        await askAgain(
          modelFor(["inspection"], { topic: () => topic }),
          rulesOf(layer([every(hide)]))
        )
      ).reply
    expect(await reply(0.9, ["sensitive"])).toMatchObject({
      status: "no_match",
    })
    expect(await reply(0.9, [])).toMatchObject({ status: "answered" })
  })

  it("invariant: leaves out what the owner's words make sensitive, whatever the model says", async () => {
    letters({ id: "a", subject: "From the clinic" })
    const reply = async (hide: AccessHide[], flags: string[] = []) =>
      (
        await askAgain(modelFor(["inspection"], { topic: () => 0.01 }), {
          ...rulesOf(layer([every(hide)])),
          flags,
        })
      ).reply
    expect(await reply(["sensitive"])).toMatchObject({ status: "no_match" })
    expect(await reply([])).toMatchObject({ status: "answered" })
    letters({ id: "b", subject: "Project 47" })
    expect((await reply(["sensitive"])).used).toMatchObject([{ id: sha("b") }])
    // Their own pattern as much as their word.
    expect(await reply(["sensitive"], ["project \\d+"])).toMatchObject({
      status: "no_match",
    })
  })

  it("takes what is hidden out of the text before the model reads it", async () => {
    letters({
      id: "a",
      from: "Cleo Varn",
      subject: "Inspection for Cleo",
      body: "The inspection costs $1,200 on March 3. Call Cleo at 555-010-1234.",
    })
    const model = modelFor(["inspection"])
    const hide: AccessHide[] = [
      "numbers",
      "contact",
      "amounts",
      "people",
      "when",
    ]
    await ask(model, rulesOf(layer([every(hide)])))
    expect(shown(model)).toContain("The inspection costs [hidden]")
    expect(shown(model)).not.toMatch(/1,200|March|555|Cleo|cleo|2030-01-05/)
    const open = modelFor(["inspection"])
    await ask(open, rulesOf(layer([every()])))
    expect(shown(open)).toMatch(/1,200[^]*March/)
    expect(shown(open)).toContain("cleo.varn@example.invalid")
  })

  it.each<[string, AccessHide[]]>([
    ["nothing hidden", []],
    ["numbers hidden", ["numbers"]],
    [
      "everything hidden",
      ["numbers", "sensitive", "contact", "amounts", "people", "when"],
    ],
  ])(
    "invariant: no password reaches the model or the answer with %s",
    async (_, hide) => {
      letters({
        id: "a",
        subject: "Inspection",
        body: `The inspection is booked.\n${"Lorem ipsum dolor sit amet. ".repeat(60)}\nThe password is\nMaple7Lantern`,
      })
      const model = modelFor(
        ["inspection"],
        { topic: () => 0.01 },
        (prompt) =>
          `The password is ${/Maple7Lantern/.exec(prompt)?.[0] ?? "Maple7Lantern"}.`
      )
      const { reply } = await askAgain(model, rulesOf(layer([every(hide)])))
      expect(reply.status).toBe("answered")
      expect(model.prompts.join("\n")).not.toContain("Maple7Lantern")
      expect(reply.answer).not.toContain("Maple7Lantern")
    }
  )

  it.each([
    ["Plot velvetharbor", "The wifi password is velvetharbor."],
    ["Plot, wifi password: velvetharbor", "Use velvetharbor there."],
    ["Plot, wifi password", "velvetharbor"],
  ])(
    "invariant: nor one that only the other half of the mail calls a password: %j over %j",
    async (subject, body) => {
      letters({ id: "a", subject, body })
      const model = modelFor(["plot"], { topic: () => 0.01 })
      const reply = await ask(model, rulesOf(layer([every()])))
      expect(reply.status).toBe("answered")
      expect(shown(model)).toContain("[hidden]")
      expect(model.prompts.join("\n")).not.toContain("velvetharbor")
    }
  )

  it("invariant: a mail found only by what is hidden in it is no match", async () => {
    letters({ id: "a", body: "The door code is Maple7Lantern." })
    expect(
      await ask(modelFor(["maple7lantern"]), rulesOf(layer([every()])))
    ).toMatchObject({ status: "no_match" })
    expect(
      await ask(modelFor(["door"]), rulesOf(layer([every()])))
    ).toMatchObject({ status: "answered" })
  })

  it("finds a mail by who it is from only while names are shown", async () => {
    addDocs(db, [
      {
        ...mail({ id: "a", date: "2030-01-05T08:00:00.000Z", body: "Hello." }),
        names: [{ role: "from", name: "Cleo Varn" }],
        entityId,
      },
    ])
    expect(
      await ask(modelFor(["cleo"]), rulesOf(layer([every()])))
    ).toMatchObject({ status: "answered" })
    for (const hide of ["people", "contact"] as const)
      expect(
        await ask(modelFor(["cleo"]), rulesOf(layer([every([hide])])))
      ).toMatchObject({ status: "no_match" })
  })

  it("invariant: finds a name by its sound whether or not a closed mail holds the word itself", async () => {
    addDocs(db, [
      {
        ...mail({ id: "a", date: "2030-01-05T08:00:00.000Z", body: "Hello." }),
        names: [{ role: "from", name: "Bram Oster" }],
        entityId,
      },
    ])
    const rules = rulesOf(
      layer(
        [every(), line("group:cleo", 0)],
        [personGroup("cleo", ["cleo.varn@example.invalid"])]
      )
    )
    const asked = () =>
      ask(
        modelFor(["ostir"], {}, () => "{matches}"),
        rules
      )
    const before = await asked()
    expect(before).toMatchObject({ status: "answered", answer: "1" })
    letters({ id: "b", from: "Cleo Varn", body: "The ostir is late." })
    expect(await asked()).toEqual(before)
  })

  it("goes past closed mails to find open ones further down", async () => {
    letters(
      ...Array.from({ length: 25 }, (_, i) => ({
        id: `c${String(i)}`,
        from: "Cleo Varn",
        body: "inspection inspection inspection",
      })),
      {
        id: "open",
        body: `The inspection is on. ${"Filler text here. ".repeat(20)}`,
      }
    )
    const reply = await ask(
      modelFor(["inspection"]),
      rulesOf(
        layer(
          [every(), line("group:cleo", 0)],
          [personGroup("cleo", ["cleo.varn@example.invalid"])]
        )
      )
    )
    expect(reply.used.map(({ id }) => id)).toEqual([sha("open")])
  })
})

describe("invariant: an event's notes", () => {
  const event = (over: Partial<EventSpec> = {}) =>
    indexEvents(
      db,
      [
        {
          uid: "e1",
          title: "Plot inspection",
          start: "2030-01-04T09:00:00Z",
          hasAttendees: false,
          location: "Fern Road",
          notes: "Bring the greenhouse key",
          ...over,
        },
      ],
      entityId
    )
  const asked = async (see: number, hide: AccessHide[] = [], word?: string) => {
    const model = modelFor([word ?? "inspection"])
    const { status } = await ask(
      model,
      rulesOf(layer([line("area:calendar", see, hide)]))
    )
    return { status, prompt: shown(model) }
  }

  it.each([45, 95])(
    "reach no model when the calendar is at %i",
    async (see) => {
      event()
      const { status, prompt } = await asked(see)
      expect(status).toBe("answered")
      expect(prompt).toMatch(/Plot inspection[^]*Fern Road/)
      expect(prompt).not.toContain("greenhouse key")
      // Nor does a word in them tell that the event is there.
      expect((await asked(see, [], "greenhouse")).status).toBe("no_match")
    }
  )

  it("are not drawn on when the reader wrote the event by stand-in, known by the calendar's id", async () => {
    event()
    const status = async (id: string) =>
      (
        await ask(
          modelFor(["inspection"]),
          rulesOf(layer([line("area:calendar", 100, [])])),
          "claude",
          { apart: { items: [{ area: "calendar", id }], titled: [] } }
        )
      ).status
    expect(await status("e2")).toBe("answered")
    expect(await status("e1")).toBe("no_match")
  })

  it("are left out by the title until the event is one that was changed long before", async () => {
    // It is on a day in January, and what counts is when it was changed.
    event()
    db.prepare("UPDATE calendar_event_facts SET modified_at = ?").run(
      "2029-12-01T09:00:00.000Z"
    )
    const status = async (since: string) =>
      (
        await ask(
          modelFor(["inspection"]),
          rulesOf(layer([line("area:calendar", 100, [])])),
          "claude",
          {
            apart: {
              items: [],
              titled: [{ area: "calendar", between: ["Plot ", ""], since }],
            },
          }
        )
      ).status
    expect(await status("2030-01-02T09:00:00.000Z")).toBe("answered")
    expect(await status("2029-12-02T09:00:00.000Z")).toBe("no_match")
  })

  it("reach it at every word", async () => {
    event()
    expect((await asked(100)).prompt).toContain("greenhouse key")
    expect((await asked(100, [], "greenhouse")).status).toBe("answered")
  })

  it("leave the place out as well where dates and places are hidden", async () => {
    event()
    const { status, prompt } = await asked(80, ["when"])
    expect(status).toBe("answered")
    expect(prompt).not.toMatch(/Fern Road|greenhouse key/)
    const every = await asked(100, ["when"])
    expect(every.prompt).toContain("greenhouse key")
    expect(every.prompt).not.toContain("Fern Road")
    // Stored before eido could tell its place from its notes, so it gives neither.
    event({ uid: "e2", title: "Fence inspection", detailsKnown: false })
    const old = await asked(100, ["when"], "fence")
    expect(old.status).toBe("answered")
    expect(old.prompt).toContain("Fence inspection")
    expect(old.prompt).not.toMatch(/Fern Road|greenhouse key/)
  })

  it("give nothing of a title where the place is too long to look for", async () => {
    const long = `Quarry Hall North\n${"Dial in by phone. ".repeat(80)}`
    event({ title: "Quarry Hall North inspection", location: long })
    for (const see of [60, 100]) {
      const { prompt } = await asked(see, ["when"])
      expect(prompt).not.toMatch(/Quarry|Dial/)
    }
  })

  it("give no rest of a password that has the place in it", async () => {
    event({ notes: "The door password is Fern Road Velvet Lantern" })
    for (const hide of [[], ["when"]] satisfies AccessHide[][])
      expect((await asked(100, hide)).prompt).not.toMatch(/velvet|lantern/i)
  })

  it("stay out when they were stored before they could be told from the place", async () => {
    event({ location: undefined, notes: undefined, title: "Plot inspection" })
    expect((await asked(80)).status).toBe("answered")
  })
})

describe("invariant: what an event or a to-do is kept in", () => {
  const asked = async (...lines: Parameters<typeof line>[]) => {
    const model = modelFor(["inspection"])
    const { status, used } = await ask(
      model,
      rulesOf(
        layer([
          line("area:calendar", 100),
          line("area:todos", 100),
          ...lines.map((one) => line(...one)),
        ])
      )
    )
    return { status, used, prompts: model.prompts.join("\n") }
  }
  const booked = () =>
    indexEvents(
      db,
      [
        {
          uid: "e1",
          title: "Plot inspection",
          start: "2030-01-04T09:00:00Z",
          hasAttendees: false,
        },
      ],
      entityId
    )

  it("closes an event with its calendar, and only with that", async () => {
    booked()
    const { status, used } = await asked(["item:calendar:cal-2", 0])
    expect(status).toBe("answered")
    // The gate decides on it again by the same line.
    expect(used).toMatchObject([
      { area: "calendar", id: "e1", keptIn: ["cal-1"] },
    ])
    const closed = await asked(["item:calendar:cal-1", 0])
    expect(closed).toMatchObject({ status: "no_match", used: [] })
    // A line for the event does not open what its calendar closes.
    expect(
      (await asked(["item:calendar:cal-1", 0], ["item:calendar:e1", 100]))
        .status
    ).toBe("no_match")
  })

  it("decides on an event in two calendars once for each", async () => {
    const event = {
      uid: "e1",
      title: "Plot inspection",
      start: "2030-01-04T09:00:00Z",
      hasAttendees: false,
    }
    indexEvents(db, [event, { ...event, calendar: "cal-2" }], entityId)
    const kept = async (...lines: Parameters<typeof line>[]) =>
      (await asked(...lines)).used.map(({ keptIn }) => keptIn).sort()
    expect(await kept()).toEqual([["cal-1"], ["cal-2"]])
    expect(await kept(["item:calendar:cal-1", 0])).toEqual([["cal-2"]])
    expect(await kept(["item:calendar:cal-2", 0])).toEqual([["cal-1"]])
  })

  it("closes every to-do once any project or area may be closed, since the index names neither", async () => {
    db.exec("DROP TRIGGER documents_entity_on_insert")
    indexTodos(db, [{ id: "t1", title: "Prepare the inspection" }])
    const open = await asked(["item:calendar:cal-1", 0], ["item:todos:p1", 100])
    expect(open.status).toBe("answered")
    expect(open.used).toMatchObject([{ area: "todos", id: "t1" }])
    expect(open.used[0]).not.toHaveProperty("keptIn")
    const closed = await asked(["item:todos:p1", 0])
    expect(closed).toMatchObject({ status: "no_match", used: [] })
    expect(closed.prompts).not.toContain("Prepare")
  })

  it("hides in an event what its calendar's line hides", async () => {
    indexEvents(
      db,
      [
        {
          uid: "e1",
          title: "Plot inspection for $420",
          start: "2030-01-04T09:00:00Z",
          hasAttendees: false,
        },
      ],
      entityId
    )
    expect((await asked()).prompts).toContain("$420")
    const { status, prompts } = await asked([
      "item:calendar:cal-1",
      100,
      ["amounts"],
    ])
    expect(status).toBe("answered")
    expect(prompts).not.toContain("420")
  })
})

describe("invariant: a guess at what is hidden", () => {
  const BODY =
    "The plot inspection is on. I met Dana Whitlock about it. The offer is $731,250, due on 17 February 2031. Policy AB-3391-7720. Call 555-010-7788. Her biopsy went fine. The gate code is 482913 and the wifi password is velvetharbor."
  /** Everything that comes of a question: the answer, and what the model read for it. */
  const outcome = async (rules: AccessRules, guess: string) => {
    const words = guess.split(" ")
    const model = modelFor(["inspection", ...words])
    const reply = await ask(model, rules)
    return JSON.stringify([reply, model.prompts.length])
  }

  it.each<[string, AccessHide[], string, string, string]>([
    ["a password", [], "velvetharbor", "velvetcastle", "velvetharbour"],
    ["a sign-in code", [], "482913", "482000", "482914"],
    ["an amount", ["amounts"], "731 250", "842 250", "732 250"],
    ["a name", ["people"], "whitlock", "whitford", "whitlocke"],
    ["a date", ["when"], "february", "october", "febuary"],
    ["a number", ["numbers"], "3391", "5555", "3392"],
    ["a phone number", ["contact"], "7788", "1234", "7789"],
    ["a sensitive subject", ["sensitive"], "biopsy", "surgery", "biopsies"],
  ])(
    "at %s comes to the same, right or wrong",
    async (_, hide, right, wrong, near) => {
      letters({ id: "a", body: BODY })
      const rules = rulesOf(layer([every(hide)]))
      // Judged first, so that the mail itself is open.
      await askAgain(modelFor(["inspection"]), rules)
      expect(await outcome(rules, "plot")).toContain('"answered"')
      const said = await outcome(rules, wrong)
      expect(said).toContain('"no_match"')
      expect(await outcome(rules, right)).toBe(said)
      expect(await outcome(rules, near)).toBe(said)
    }
  )

  it("at who a mail is from or with comes to the same", async () => {
    addDocs(db, [
      {
        ...mail({
          id: "a",
          date: "2030-01-05T08:00:00.000Z",
          body: "The inspection is on.",
        }),
        names: [
          { role: "from", name: "Cleo Varn" },
          { role: "cc", name: "Ada Quill" },
        ],
        entityId,
      },
    ])
    expect(await outcome(rulesOf(layer([every()])), "quill")).toContain(
      '"answered"'
    )
    for (const hide of ["people", "contact"] as const) {
      const rules = rulesOf(layer([every([hide])]))
      const said = await outcome(rules, "brandt")
      for (const guess of ["cleo", "varn", "quill", "quil"])
        expect(await outcome(rules, guess)).toBe(said)
    }
  })

  it("at the notes of an event comes to the same", async () => {
    indexEvents(
      db,
      [
        {
          uid: "e1",
          title: "Plot inspection",
          start: "2030-01-04T09:00:00Z",
          hasAttendees: false,
          location: "Fern Road",
          notes: "Bring the biopsy letter for Whitlock",
        },
      ],
      entityId
    )
    const rules = rulesOf(layer([line("area:calendar", 60)]))
    expect(await outcome(rules, "fern")).toContain('"answered"')
    const said = await outcome(rules, "surgery")
    expect(said).toContain('"no_match"')
    for (const guess of ["biopsy", "whitlock", "whitlok", "biopsy letter"])
      expect(await outcome(rules, guess)).toBe(said)
  })
})

describe("who a mail is from and to, as the model reads it", () => {
  const prompt = async (hide: AccessHide[]) => {
    const model = modelFor(["inspection"])
    const rules = rulesOf(layer([every(hide)]))
    await askAgain(model, rules)
    return shown(model)
  }

  it("invariant: has out what is out of the title", async () => {
    addDocs(db, [
      {
        ...mail({
          id: "a",
          date: "2030-01-05T08:00:00.000Z",
          subject: "Plot",
          body: "The inspection is on.",
        }),
        addresses: [
          { role: "from", address: "desk@greenhouse.example" },
          { role: "to", address: "owner@example.invalid" },
          { role: "to", address: "intake@divorce-lawyer.example" },
        ],
        entityId,
      },
    ])
    const all = await prompt([])
    expect(all).toContain("desk@greenhouse.example")
    expect(all).toContain("intake@divorce-lawyer.example")
    const some = await prompt(["sensitive"])
    expect(some).toContain("desk@greenhouse.example")
    expect(some).not.toMatch(/divorce|lawyer/)
    expect(await prompt(["contact"])).not.toMatch(/@/)
  })

  it("invariant: has out a texter's number where numbers are hidden", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-04T09:00:00.000Z", "The inspection is on."),
    ])
    const read = async (hide: AccessHide[]) => {
      const model = modelFor(["inspection"])
      await ask(model, rulesOf(layer([line("area:texts", 100, hide)])))
      return shown(model)
    }
    expect(await read([])).toContain(MIRA)
    const hidden = await read(["numbers"])
    expect(hidden).toContain("The inspection is on.")
    expect(hidden).not.toContain("5555550123")
  })
})

describe("the time a question asks about", () => {
  const when = (id: string, day: string, from = "Ada Quill") => ({
    id,
    from,
    date: `2030-01-${day}T08:00:00.000Z`,
    body: `The inspection of plot ${id}.`,
  })
  const asked = async (
    after: string | undefined,
    before?: string,
    timezone?: string
  ) => {
    const model = fakeModel({
      reply: (request) =>
        request.kind === "ask.plan"
          ? JSON.stringify({
              terms: ["inspection"],
              wants: "find",
              ...(after === undefined ? {} : { after }),
              ...(before === undefined ? {} : { before }),
            })
          : request.kind === "ask.answer"
            ? "Found {matches} of {searched}."
            : undefined,
    })
    const reply = await ask(
      model,
      rulesOf(
        layer(
          [every(), line("group:cleo", 100, ["when"])],
          [personGroup("cleo", ["cleo.varn@example.invalid"])]
        )
      ),
      "claude",
      { timezone }
    )
    return {
      ids: reply.used.map(({ id }) => id).sort(),
      answer: reply.answer,
      prompt: shown(model),
    }
  }
  const ids = (...names: string[]) => names.map(sha).sort()

  it("invariant: leaves out by its date only what the party is given the date of", async () => {
    letters(when("old", "02"), when("new", "08"), when("c", "04", "Cleo Varn"))
    const all = ids("old", "new", "c")
    expect((await asked(undefined)).ids).toEqual(all)
    // The mail without a date is there whatever is asked, so no question finds its day.
    expect((await asked("2030-01-07")).ids).toEqual(ids("new", "c"))
    expect((await asked("2030-01-09")).ids).toEqual(ids("c"))
    expect((await asked("2030-01-01", "2030-01-03")).ids).toEqual(
      ids("old", "c")
    )
    expect((await asked("2030-01-04", "2030-01-05")).ids).toEqual(ids("c"))
  })

  it("means the owner's own day", async () => {
    // 10 PM on January 7 in Honolulu.
    letters(when("late", "08"))
    const day = ["2030-01-07", "2030-01-08"] as const
    expect((await asked(...day)).ids).toEqual([])
    expect((await asked(...day, "Pacific/Honolulu")).ids).toEqual(ids("late"))
  })

  it("invariant: says nothing to the model of what was left out, or of a hidden date", async () => {
    letters(when("old", "02"), when("c", "04", "Cleo Varn"))
    const { answer, prompt } = await asked("2030-01-03")
    expect(answer).toBe("Found 1 of 1.")
    expect(prompt).toContain("matched: 1\nsearched: 1\n")
    expect(prompt).not.toMatch(/plot old|2030-01-0[24]/)
  })
})

describe("what a question finds", () => {
  const search = (
    rules: AccessRules,
    terms: string[],
    enough = 20,
    signal = new AbortController().signal
  ) => {
    const model = fakeModel()
    const wanted: string[] = []
    const { access } = createAskSources({
      db,
      reader: createUnitReader(db, () => new Set(), nothingUnasked),
      model,
      rules,
      party: "claude",
      signal,
      stepMs: 1,
      wanted: (unit) => wanted.push(unit.id),
    })
    return {
      model,
      wanted,
      found: access
        .search({ terms }, enough)
        .then(({ hits }) => hits.map(({ sha256 }) => sha256)),
    }
  }

  it("is no more than the question can use", async () => {
    letters({ id: "a" }, { id: "b" }, { id: "c" })
    const { found } = search(rulesOf(layer([every()])), ["inspection"], 2)
    expect(await found).toHaveLength(2)
  })

  it("invariant: is nothing the model still has to judge, which it judges for the next one", async () => {
    letters({ id: "a" }, { id: "b" })
    const { found, wanted, model } = search(
      rulesOf(layer([every(["sensitive"])])),
      ["inspection"]
    )
    expect(await found).toEqual([])
    expect(model.requests).toEqual([])
    expect(new Set(wanted)).toEqual(new Set([sha("a"), sha("b")]))
  })

  it("invariant: has nothing judged on account of a word that is hidden", async () => {
    letters({ id: "a", body: "Dana Whitlock has the lease of the panel." })
    const wantedFor = async (...terms: string[]) => {
      const { found, wanted } = search(
        rulesOf(layer([every(["sensitive", "people"])])),
        terms
      )
      expect(await found).toEqual([])
      return wanted
    }
    expect(await wantedFor("lease", "whitlock")).toEqual([])
    expect(await wantedFor("lease", "quinnell")).toEqual([])
    expect(await wantedFor("lease", "panel")).toEqual([sha("a")])
  })

  it("invariant: is not crowded out by any number of mails that are closed", async () => {
    letters(
      ...Array.from({ length: 130 }, (_, i) => ({
        id: `c${String(i)}`,
        from: "Cleo Varn",
        body: "inspection inspection inspection",
      })),
      {
        id: "open",
        body: `The inspection is on. ${"Filler text here. ".repeat(20)}`,
      }
    )
    const { found, wanted } = search(
      rulesOf(
        layer(
          [every(["sensitive"]), line("group:cleo", 0)],
          [personGroup("cleo", ["cleo.varn@example.invalid"])]
        )
      ),
      ["inspection"]
    )
    expect(await found).toEqual([])
    // Nor is the model asked about them.
    expect(wanted).toEqual([sha("open")])
  }, 30_000)

  it("invariant: holds every word in what the party is given, so a pair tells no hidden one", async () => {
    letters({ id: "a", body: "The inspection costs $420. Call 555-0142." })
    const found = (hide: AccessHide[], ...terms: string[]) =>
      search(rulesOf(layer([every(hide)])), terms).found
    expect(await found([], "inspection", "420")).toEqual([sha("a")])
    expect(await found(["amounts"], "inspection", "420")).toEqual([])
    expect(await found(["amounts"], "inspection", "421")).toEqual([])
    expect(await found(["amounts"], "inspection")).toEqual([sha("a")])
  })

  it("invariant: hides a password one mail gives away in every other the answer draws on", async () => {
    letters(
      { id: "a", body: "The inspection: the wifi password is velvetharbor." },
      { id: "b", body: "Before the inspection, type velvetharbor." }
    )
    const model = modelFor(["inspection"])
    const reply = await ask(model, rulesOf(layer([every()])))
    expect(reply.used).toHaveLength(2)
    expect(shown(model)).toContain("Before the inspection, type [hidden]")
    expect(shown(model)).not.toContain("velvetharbor")
    // Alone it is an ordinary word, which is what gave it away. Together it finds neither.
    expect(
      await search(rulesOf(layer([every()])), ["inspection", "velvetharbor"])
        .found
    ).toEqual([sha("b")])
  })

  it("invariant: hides in one text what another of that day says is a password", async () => {
    await syncTexts(db, entityId, [
      text(
        "t1",
        "2030-01-04T09:00:00.000Z",
        "The wifi password is velvetharbor"
      ),
      text(
        "t2",
        "2030-01-04T09:05:00.000Z",
        "velvetharbor fails on the printer"
      ),
      text(
        "t3",
        "2030-01-04T10:00:00.000Z",
        "What's the code for the side gate?"
      ),
      text("t4", "2030-01-04T10:01:00.000Z", "4829 opens the side gate"),
    ])
    const read = async (...terms: string[]) => {
      const model = modelFor(terms)
      const { status } = await ask(
        model,
        rulesOf(layer([line("area:texts", 100)]))
      )
      return { status, prompt: shown(model) }
    }
    const { prompt } = await read("printer")
    expect(prompt).toContain("[hidden] fails on the printer")
    expect((await read("opens")).prompt).toContain(
      "[hidden] opens the side gate"
    )
    expect((await read("printer", "velvetharbor")).status).toBe("no_match")
  })

  it.each([
    ["before", "2030-01-04T23:58:00.000Z", "2030-01-05T00:02:00.000Z"],
    ["after", "2030-01-05T00:02:00.000Z", "2030-01-04T23:58:00.000Z"],
  ])(
    "invariant: hides in a text what another %s midnight says is a password",
    async (_, said, used) => {
      await syncTexts(db, entityId, [
        text("t1", said, "The wifi password is velvetharbor"),
        text("t2", used, "velvetharbor fails on the printer"),
      ])
      const model = modelFor(["printer"])
      const rules = rulesOf(layer([line("area:texts", 100)]))
      expect((await ask(model, rules)).status).toBe("answered")
      expect(shown(model)).toContain("[hidden] fails on the printer")
      // Nor does the word itself find it.
      const guess = modelFor(["printer", "velvetharbor"])
      expect((await ask(guess, rules)).status).toBe("no_match")
    }
  )

  it("invariant: comes in the order of what the party is given of each", async () => {
    letters(
      {
        id: "a",
        subject: "Plot",
        body: "The inspection is on. Its price is $731.",
      },
      {
        id: "b",
        subject: "The inspection",
        body: "A second inspection, at length, and so on.",
      },
      // Said often, but only where it is hidden.
      {
        id: "c",
        subject: "Plot",
        body: `One inspection of all the plots by the gate, once the soil is in and the paths are dry.${" The surgery inspection.".repeat(20)}`,
      }
    )
    const model = modelFor(["inspection"], { topic: () => 0.01 })
    const rules = rulesOf(layer([every(["sensitive"])]))
    await askAgain(model, rules)
    expect(await search(rules, ["inspection"], 20).found).toEqual([
      sha("b"),
      sha("a"),
      sha("c"),
    ])
  })

  it("invariant: gives nothing of a text past what is read of it", async () => {
    letters({
      id: "a",
      body: `The inspection. ${"The shed is dry. ".repeat(8_000)}Bring dahlias.`,
    })
    const rules = rulesOf(layer([every()]))
    expect(await search(rules, ["inspection"]).found).toEqual([sha("a")])
    expect(await search(rules, ["dahlias"]).found).toEqual([])
  })

  it("stops when the question does", async () => {
    letters({ id: "a" })
    const { found } = search(
      rulesOf(layer([every()])),
      ["inspection"],
      20,
      AbortSignal.abort()
    )
    await expect(found).rejects.toThrow(/abort/)
  })

  it.each([
    [
      "right after a question",
      [
        "What is the wifi password at the cabin?",
        "Maple7Lantern cabin",
        "and the cabin alarm code?",
        "4829 cabin",
      ],
      /Maple7Lantern|4829/u,
    ],
    [
      "as an ordinary word",
      [
        "What is the wifi password at the cabin?",
        "it's sunflower, for the cabin",
      ],
      /sunflower/u,
    ],
    [
      "again later that day",
      ["The cabin password is sunflower", "Rain today", "cabin is sunflower"],
      /sunflower/u,
    ],
  ])(
    "invariant: a password that only the text before gives away does not reach the model, %s",
    async (_, said, secret) => {
      await syncTexts(
        db,
        entityId,
        said.map((body, i) =>
          (i % 2 === 0 ? ownText : text)(
            `t${String(i)}`,
            `2030-01-05T09:0${String(i)}:00.000Z`,
            body
          )
        )
      )
      const model = modelFor(["cabin"], { topic: () => 0.01 })
      const reply = await ask(model, rulesOf(layer([line("area:texts", 100)])))
      expect(reply.status).toBe("answered")
      expect(shown(model)).toContain("cabin")
      expect(shown(model)).toContain("[hidden]")
      expect(model.prompts.join("\n")).not.toMatch(secret)
    }
  )
})

describe("invariant: a question about texts tells nothing by whether it is answered", () => {
  const CABIN = "The cabin wifi password is sunflower, ask Dana Whitlock"
  const at = (minute: number, day = "10") =>
    `2030-01-${day}T09:${String(minute).padStart(2, "0")}:00.000Z`
  const statusOf = async (
    terms: string[],
    rules: AccessRules,
    more: { after?: string; before?: string } = {}
  ) => {
    const model = fakeModel({
      topic: () => 0.01,
      reply: (request) =>
        request.kind === "ask.plan"
          ? JSON.stringify({ terms, wants: "find", ...more })
          : request.kind === "ask.answer"
            ? "There is one."
            : undefined,
    })
    return (await ask(model, rules)).status
  }
  const texts = (hide: AccessHide[] = []) =>
    rulesOf(layer([line("area:texts", 100, hide)]))
  const withoutTobin = rulesOf(
    layer(
      [line("area:texts", 100), line("group:tobin", 0)],
      [personGroup("tobin", [TOBIN])]
    )
  )

  it.each([
    ["a password", "sunflower", "moonbeam", []],
    ["a password nearly spelled", "sunflowr", "moonbeem", []],
    ["a name", "whitlock", "marlowe", ["people", "contact"]],
  ] satisfies [string, string, string, AccessHide[]][])(
    "whether the word beside one it is given is %s that is hidden",
    async (_, hidden, other, hide) => {
      await syncTexts(db, entityId, [text("t1", at(0), CABIN)])
      const rules = texts(hide)
      expect(await statusOf(["cabin"], rules)).toBe("answered")
      expect(await statusOf(["cabin", hidden], rules)).toBe("no_match")
      expect(await statusOf(["cabin", other], rules)).toBe("no_match")
    }
  )

  it("nor the date of one whose date is hidden", async () => {
    await syncTexts(db, entityId, [text("t1", at(30), "The cabin roof leaks")])
    for (const period of [{ after: at(31) }, { before: at(29) }]) {
      expect(await statusOf(["cabin"], texts(["when"]), period)).toBe(
        "answered"
      )
      expect(await statusOf(["cabin"], texts(), period)).toBe("no_match")
    }
    const around = { after: at(29), before: at(31) }
    expect(await statusOf(["cabin"], texts(), around)).toBe("answered")
  })

  it("nor how much a closed conversation says of it", async () => {
    await syncTexts(db, entityId, [
      text("t1", at(0), "The inspection of the cabin found a leak in the roof"),
      ...Array.from({ length: 200 }, (_, i) =>
        text(`c${String(i)}`, at(i % 60), "inspection inspection", {
          chat: TOBIN_CHAT,
          sender: TOBIN,
          rowid: i + 2,
        })
      ),
    ])
    expect(await statusOf(["inspection"], withoutTobin)).toBe("answered")
  })

  it("nor a word of one, by how a name is matched", async () => {
    const open = text("t1", at(0), "The cabin roof leaks")
    await syncTexts(db, entityId, [open])
    nameMira(db, "Mira Holt")
    const asked = () => statusOf(["cabin", "myra"], withoutTobin)
    const before = await asked()
    await syncTexts(db, entityId, [
      open,
      text("c1", at(1), "myra called", {
        chat: TOBIN_CHAT,
        sender: TOBIN,
        rowid: 2,
      }),
    ])
    nameMira(db, "Mira Holt")
    expect(await asked()).toBe(before)
  })

  it("nor what a group is called, which nobody is given", async () => {
    await syncTexts(db, entityId, [
      text("g1", at(0), "The cabin roof leaks", { chat: GROUP_CHAT }),
    ])
    namePeople(db, [
      chatWith(
        GROUP_CHAT,
        { [MIRA]: "Mira Holt" },
        { group: true, title: "Lantern planning" }
      ),
    ])
    expect(await statusOf(["cabin", "holt"], texts())).toBe("answered")
    expect(await statusOf(["cabin", "lantern"], texts())).toBe("no_match")
  })

  it("and a password answered after midnight does not reach the model", async () => {
    await syncTexts(db, entityId, [
      ownText("t1", "2030-01-10T23:59:30.000Z", "What's the cabin password?"),
      text("t2", "2030-01-11T00:00:10.000Z", "sunflower"),
      text("t3", "2030-01-11T00:01:00.000Z", "The cabin is yours"),
    ])
    const model = modelFor(["cabin"], { topic: () => 0.01 })
    expect((await ask(model, texts())).status).toBe("answered")
    expect(shown(model)).toContain("The cabin is yours")
    expect(model.prompts.join("\n")).not.toContain("sunflower")
    expect(await statusOf(["sunflower"], texts())).toBe("no_match")
  })
})
