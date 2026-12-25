import type { DatabaseSync } from "node:sqlite"
import { validateGateAssistantAskAnswer } from "@eido/schemas"
import type { AccessHide } from "@eido/schemas"
import { beforeEach, describe, expect, it } from "vitest"
import { assistantAsk } from "../assistant/ask"
import {
  MIRA,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { indexEvents, mail, sha } from "../context/context.test-support"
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
import type { AccessRules } from "./rules"
import { createAskSources } from "./sources"
import { createUnitReader } from "./units"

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

const ask = (model: FakeModel, rules: AccessRules, party = "claude") =>
  assistantAsk(
    { question: "What about the inspection?", party, rules },
    {
      db,
      reader: createUnitReader(db, () => new Set(), nothingUnasked),
      model,
      queue: model.queue,
      budgetTokens: 3_000,
    }
  )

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
        // The gate hides these in the answer, whatever the model made of the text.
        names: ["cleo", "varn", "bram", "oster"],
        matches: { topics: [], unjudged: [] },
        sensitive: true,
        length: 25,
      },
    ])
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
    const reply = await ask(model, closedTopic)
    expect(reply.used).toMatchObject([
      { id: sha("b"), matches: { topics: [{ group: "health", sure: 2 }] } },
    ])
    expect(shown(model)).not.toContain("knee")
    expect(model.judged()).toBe(2)
  })

  it("invariant: a mail that could not be judged is closed by a topic, never opened by one", async () => {
    letters({ id: "a" })
    const odd: Answers = {
      reply: (request) =>
        request.includeTokenProbabilities === true
          ? "yes, all of it"
          : undefined,
    }
    expect(await ask(modelFor(["inspection"], odd), closedTopic)).toMatchObject(
      {
        status: "no_match",
      }
    )
    const opening = rulesOf(
      layer(
        [line("area:email", 0), line("group:health", 100)],
        [topicGroup("health", "Health", ["email"])]
      )
    )
    expect(await ask(modelFor(["inspection"], odd), opening)).toMatchObject({
      status: "no_match",
    })
    expect(
      await ask(modelFor(["inspection"], { topic: () => 0.9 }), opening)
    ).toMatchObject({ status: "answered" })
  })

  it("leaves a sensitive mail out only while sensitive subjects are hidden", async () => {
    letters({ id: "a" })
    const sensitive: Answers = { topic: () => 0.9 }
    expect(
      await ask(
        modelFor(["inspection"], sensitive),
        rulesOf(layer([every(["sensitive"])]))
      )
    ).toMatchObject({ status: "no_match" })
    expect(
      await ask(modelFor(["inspection"], sensitive), rulesOf(layer([every()])))
    ).toMatchObject({ status: "answered" })
  })

  it("invariant: leaves out what the owner's words make sensitive, whatever the model says", async () => {
    letters({ id: "a", subject: "From the clinic" })
    const calm: Answers = { topic: () => 0.01 }
    const reply = (hide: AccessHide[]) =>
      ask(modelFor(["inspection"], calm), rulesOf(layer([every(hide)])))
    expect(await reply(["sensitive"])).toMatchObject({ status: "no_match" })
    expect(await reply([])).toMatchObject({ status: "answered" })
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
      const reply = await ask(model, rulesOf(layer([every(hide)])))
      expect(reply.status).toBe("answered")
      expect(model.prompts.join("\n")).not.toContain("Maple7Lantern")
      expect(reply.answer).not.toContain("Maple7Lantern")
    }
  )

  it.each([
    ["Survey velvetharbor", "The wifi password is velvetharbor."],
    ["Survey, wifi password: velvetharbor", "Use velvetharbor there."],
    ["Survey, wifi password", "velvetharbor"],
  ])(
    "invariant: nor one that only the other half of the mail calls a password: %j over %j",
    async (subject, body) => {
      letters({ id: "a", subject, body })
      const model = modelFor(["survey"], { topic: () => 0.01 })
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
  })

  it("stay out when they were stored before they could be told from the place", async () => {
    event({ location: undefined, notes: undefined, title: "Plot inspection" })
    expect((await asked(80)).status).toBe("answered")
  })
})

describe("judging for a question", () => {
  it("asks the model about no more documents than the question can use", async () => {
    letters({ id: "a" }, { id: "b" }, { id: "c" })
    const model = fakeModel({ topic: () => 0.05 })
    const { access } = createAskSources({
      db,
      reader: createUnitReader(db, () => new Set(), nothingUnasked),
      model,
      rules: rulesOf(layer([every(["sensitive"])])),
      party: "claude",
      signal: new AbortController().signal,
    })
    const views = await access.open(
      [sha("a"), sha("b"), sha("c")],
      ["inspection"],
      1,
      model.client
    )
    expect([...views.keys()]).toEqual([sha("a")])
    expect(model.requests).toHaveLength(1)
  })

  it("goes on with what is known once its time is up, and stops when the question does", async () => {
    letters({ id: "a" }, { id: "b" })
    const rules = rulesOf(layer([every(["sensitive"])]))
    const wanted: string[] = []
    const stuck = fakeModel({
      before: (_, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () =>
            reject(new Error("given up"))
          )
        }),
    })
    const sources = (signal: AbortSignal, judgeMs: number) =>
      createAskSources({
        db,
        reader: createUnitReader(db, () => new Set(), nothingUnasked),
        model: stuck,
        rules,
        party: "claude",
        signal,
        judgeMs,
        wanted: (unit) => wanted.push(unit.id),
      }).access
    const never = new AbortController().signal
    // Whether they are sensitive is unknown, so neither is open.
    expect(
      (
        await sources(never, 20).open(
          [sha("a"), sha("b")],
          ["inspection"],
          20,
          stuck.client
        )
      ).size
    ).toBe(0)
    expect(stuck.requests).toHaveLength(1)
    // Both are judged ahead of the next question.
    expect(wanted).toEqual([sha("a"), sha("b")])
    const stop = new AbortController()
    const stopped = sources(stop.signal, 60_000).open(
      [sha("a")],
      ["inspection"],
      20,
      stuck.client
    )
    setTimeout(() => stop.abort(), 10)
    await expect(stopped).rejects.toThrow("given up")
  })
})
