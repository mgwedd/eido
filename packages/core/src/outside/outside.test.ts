import type { DatabaseSync } from "node:sqlite"
import {
  GateRequestError,
  GateUnavailableError,
  RemoteInferenceError,
} from "@eido/gate"
import {
  OUTSIDE_PROMPT_BYTES,
  summaryCap,
  validateGateOutsideRequest,
} from "@eido/schemas"
import type {
  AccessHide,
  AccessWhen,
  GateAccessLine,
  GateAccessRules,
  GateOutsideReply,
  GateOutsideRequest,
  InferenceVendor,
} from "@eido/schemas"
import { beforeEach, describe, expect, it } from "vitest"
import {
  nothingUnasked,
  fakeModel,
  layer,
  line,
  rulesOf,
  topicGroup,
} from "../access/access.test-support"
import type { Answers, FakeModel } from "../access/access.test-support"
import { readSummary, writeSummary } from "../access/cache"
import { NOBODY_LISTED } from "../access/listed"
import { summaryLength } from "../access/summary"
import type { HiddenFrom } from "../access/summary"
import { createUnitReader } from "../access/units"
import { ask } from "../ask/ask"
import type { AskDeps, AskResult } from "../ask/types"
import {
  attachment,
  indexEvents,
  indexTodos,
  mail,
  sha,
} from "../context/context.test-support"
import type { MailSpec } from "../context/context.test-support"
import { openIndex } from "../index/schema"
import type { ModelClient } from "../inference/types"
import { AppleDeclinedError } from "../inference/apple"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { createAskOutside } from "./outside"

// One question of the owner's from the search to the answer, with the gate as a stand-in that
// records what it was handed. The gate's own checks are tested beside them (outside.test.ts there).

const QUESTION = "What does the survey cost?"
const ALL: InferenceVendor[] = ["lumo", "anthropic", "openai", "gemini"]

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
        body: "The survey costs 900.",
        ...spec,
      }),
      entityId,
    }))
  )
}

/** Every word of the owner's mail, for one reader. */
const allMail = (
  party: string,
  when?: AccessWhen,
  rest: Partial<GateAccessLine> = {}
): GateAccessLine => ({
  ...line("area:email", 100, [], party),
  ...(when === undefined ? {} : { when }),
  ...rest,
})

const answered = (
  text: string,
  standIns: GateOutsideReply["standIns"] = []
): GateOutsideReply => ({
  status: "answered",
  text,
  model: "example-model",
  standIns,
})

type Options = {
  layers: GateAccessRules[]
  /** The owner's own patterns. */
  patterns?: string[]
  /** What the Mac's model answers; an error is one that is down. */
  mac?: string | Error
  answers?: Answers
  gate?: (
    request: GateOutsideRequest,
    signal: AbortSignal | undefined
  ) => GateOutsideReply | Error | Promise<GateOutsideReply>
  vendors?: readonly InferenceVendor[]
  apple?: ModelClient
  question?: string
  deps?: Partial<AskDeps>
  gatherMs?: number
  answerMs?: number
  /** The Mac's model, for a test that uses its queue beside the question. */
  model?: FakeModel
}

async function turn(options: Options): Promise<{
  result: AskResult
  sent: GateOutsideRequest[]
  model: FakeModel
  logged: string[]
}> {
  const sent: GateOutsideRequest[] = []
  const logged: string[] = []
  const mac = options.mac ?? "No match found."
  const model =
    options.model ??
    fakeModel({
      ...options.answers,
      before: (request, opts) => {
        if (request.kind === "ask.answer" && mac instanceof Error) throw mac
        return options.answers?.before?.(request, opts)
      },
      reply: (request, prompt) =>
        request.kind === "ask.plan"
          ? JSON.stringify({ terms: ["survey"], wants: "find" })
          : request.kind === "ask.answer"
            ? String(mac)
            : options.answers?.reply?.(request, prompt),
    })
  const result = await ask(options.question ?? QUESTION, {
    db,
    queue: model.queue,
    budgetTokens: 3_000,
    now: () => new Date("2030-01-10T02:00:00Z"),
    timezone: "America/New_York",
    outside: createAskOutside({
      db,
      reader: createUnitReader(db, () => new Set(), nothingUnasked),
      textsOf: () => true,
      gate: {
        rules: () =>
          Promise.resolve({
            layers: options.layers,
            terms: Object.entries(rulesOf().terms).map(([subject, words]) => ({
              subject,
              words: [...words],
            })),
            patterns: options.patterns ?? [],
          }),
        capabilities: () =>
          Promise.resolve({
            providers: ALL.map((vendor) => ({
              vendor,
              key: true,
              ...((options.vendors ?? ALL).includes(vendor)
                ? { model: "example-model" }
                : {}),
            })),
            ended: [],
          }),
        outside: (request, { signal } = {}) => {
          // The gate takes nothing that is not in the schema's shape.
          expect(validateGateOutsideRequest(request)).toMatchObject({
            ok: true,
          })
          sent.push(request)
          const reply =
            options.gate?.(request, signal) ?? answered("It is 900 [M1].")
          return reply instanceof Error
            ? Promise.reject(reply)
            : Promise.resolve(reply)
        },
      },
      model: () => Promise.resolve(model),
      ...(options.apple === undefined ? {} : { apple: options.apple }),
      log: (event, fields) => logged.push(JSON.stringify([event, fields])),
      ...(options.gatherMs === undefined ? {} : { gatherMs: options.gatherMs }),
      ...(options.answerMs === undefined ? {} : { answerMs: options.answerMs }),
    }),
    ...options.deps,
  })
  return { result, sent, model, logged }
}

describe("when an AI outside eido is asked", () => {
  it("only after the Mac's answer was not good enough, unless the rule says else", async () => {
    letters({ id: "a" })
    const layers = [layer([allMail("anthropic")])]
    const good = await turn({ layers, mac: "It is 900 [M1]." })
    expect(good.sent).toEqual([])
    expect(good.result.readBy).toBeUndefined()

    for (const mac of [
      "No match found.",
      "There was never such a survey, and it does not exist.",
      "It is 900.",
    ]) {
      const { result, sent } = await turn({ layers, mac })
      expect(sent).toHaveLength(1)
      expect(result).toMatchObject({
        status: "answered",
        answer: "It is 900 [M1].",
        readBy: { party: "anthropic", model: "example-model", items: 1 },
      })
      expect(result.citations).toHaveLength(1)
    }
  })

  it("invariant: not because the model on the Mac is down", async () => {
    letters({ id: "a" })
    const sent: GateOutsideRequest[] = []
    await expect(
      turn({
        layers: [layer([allMail("anthropic")])],
        mac: new Error("the model server is down"),
        gate: (request) => {
          sent.push(request)
          return answered("It is 900 [M1].")
        },
      })
    ).rejects.toThrow("the model server is down")
    expect(sent).toEqual([])
  })

  it("before the Mac where the rule says first, and the Mac answers if it cannot", async () => {
    letters({ id: "a" })
    const layers = [layer([allMail("openai", "first")])]
    const mac = "The Mac says 900 [M1]."
    const first = await turn({ layers, mac })
    expect(first.result.readBy?.party).toBe("openai")
    expect(first.model.requests.map(({ kind }) => kind)).toEqual(["ask.plan"])

    for (const gate of [
      () => new RemoteInferenceError(504, "remote_failed", "timeout", "slow"),
      () => answered("No match found."),
    ]) {
      const { result, sent } = await turn({ layers, mac, gate })
      // It had its turn, so it is not asked again after the Mac.
      expect(sent).toHaveLength(1)
      expect(result).toMatchObject({ answer: mac })
      expect(result.readBy).toBeUndefined()
    }
  })

  it("in place of the Mac where the rule says only, with a plain refusal when it cannot", async () => {
    letters({ id: "a" })
    const layers = [layer([allMail("openai", "only")])]
    const mac = "The Mac says 900 [M1]."
    const none = await turn({
      layers,
      mac,
      gate: () => answered("No match found."),
    })
    expect(none.result).toMatchObject({
      answer: "No match found.",
      readBy: { party: "openai" },
    })
    expect(none.model.requests.map(({ kind }) => kind)).toEqual(["ask.plan"])
  })

  it.each<[string, Partial<Options>, string]>([
    [
      "it has no model",
      { vendors: ["lumo"] },
      "Your rules let only OpenAI answer this, and it could not be asked.",
    ],
    [
      "the gate refused",
      {
        gate: () =>
          new RemoteInferenceError(403, "remote_refused", "not_open", "x"),
      },
      "Your rules let only OpenAI answer this, and it could not be asked.",
    ],
    [
      "the gate cannot be reached",
      { gate: () => new GateUnavailableError("the gate is not reachable") },
      "Your rules let only OpenAI answer this, and it could not be asked.",
    ],
    [
      "the gate could not write the call down",
      {
        gate: () => new GateRequestError(503, "unavailable", "not written"),
      },
      "Your rules let only OpenAI answer this, and it could not be asked.",
    ],
    [
      "it did not answer",
      {
        gate: () =>
          new RemoteInferenceError(504, "remote_failed", "timeout", "x"),
      },
      "Your rules let only OpenAI answer this. It was asked and did not answer.",
    ],
    [
      "it refused the key",
      {
        gate: () =>
          new RemoteInferenceError(502, "remote_failed", "key_refused", "x"),
      },
      "Your rules let only OpenAI answer this, and it refused your key.",
    ],
    [
      "its answer names no source",
      { gate: () => answered("It is 900.") },
      "Your rules let only OpenAI answer this. It was asked and gave no usable answer.",
    ],
    [
      "its answer says nothing",
      { gate: () => answered(" ") },
      "Your rules let only OpenAI answer this. It was asked and gave no usable answer.",
    ],
  ])(
    "says why the only one that may answer did not: %s",
    async (_name, options, reason) => {
      letters({ id: "a" })
      const { result, model } = await turn({
        layers: [layer([allMail("openai", "only")])],
        mac: "The Mac says 900 [M1].",
        ...options,
      })
      expect(result).toMatchObject({ status: "refused", answer: "", reason })
      expect(model.requests.map(({ kind }) => kind)).toEqual(["ask.plan"])
    }
  )

  it("ahead of the Mac only when it may have every item the Mac would read", async () => {
    letters({ id: "a" }, { id: "b" })
    const closed = {
      ...line(`item:email:${"0".repeat(64)}`, 0, [], "openai"),
    }
    const layers = (extra: GateAccessLine[]) => [
      layer([allMail("openai", "first"), ...extra]),
    ]
    const mac = "The Mac says 900 [M1]."
    expect((await turn({ layers: layers([]), mac })).sent).toHaveLength(1)
    expect((await turn({ layers: layers([closed]), mac })).sent).toHaveLength(1)
    const [item] =
      (await turn({ layers: layers([]), mac })).sent[0]?.items ?? []
    const one = line(`item:email:${item?.id ?? ""}`, 0, [], "openai")
    const { result, sent } = await turn({ layers: layers([one]), mac })
    expect(sent).toEqual([])
    expect(result.answer).toBe(mac)
    // Once the Mac could not, it gets the item it may have, and no other.
    const after = await turn({ layers: layers([one]) })
    expect(after.sent.map(({ items }) => items.map(({ id }) => id))).toEqual([
      [expect.not.stringMatching(item?.id ?? "")],
    ])
  })

  it("one after another, in one order, until one has an answer", async () => {
    letters({ id: "a" })
    const { result, sent } = await turn({
      layers: [layer(["gemini", "openai", "lumo"].map((p) => allMail(p)))],
      gate: ({ party }) =>
        party === "openai" ? answered("It is 900 [M1].") : answered("Unsure."),
    })
    expect(sent.map(({ party }) => party)).toEqual(["lumo", "openai"])
    expect(result.readBy?.party).toBe("openai")
  })

  it("never for a question that is not the owner's", async () => {
    letters({ id: "a" })
    const layers = [layer([allMail("openai", "first")])]
    const { sent } = await turn({ layers, deps: { fenceQuestion: true } })
    expect(sent).toEqual([])
  })

  it("never one without a model to ask", async () => {
    letters({ id: "a" })
    const { result, sent } = await turn({
      layers: [layer([allMail("openai")])],
      vendors: [],
    })
    expect(sent).toEqual([])
    expect(result.readBy).toBeUndefined()
  })
})

describe("what the gate is handed", () => {
  it("is the item's facts, and only as much of it as the rule shows", async () => {
    letters({ id: "a", from: "Cleo Varn" })
    const every = await turn({ layers: [layer([allMail("openai")])] })
    const [whole] = every.sent[0]?.items ?? []
    expect(whole).toMatchObject({
      tag: "M1",
      area: "email",
      // Who sent it may open it. Who else is on it can only close it.
      addresses: ["cleo.varn@example.invalid"],
      others: ["bram.oster@example.invalid"],
      about: "Note a",
      text: "The survey costs 900.",
    })
    expect(whole).not.toHaveProperty("summary")

    const short = await turn({
      layers: [layer([line("area:email", 60, [], "openai")])],
      answers: { summary: () => "What a survey costs." },
    })
    const [summary] = short.sent[0]?.items ?? []
    expect(summary).toMatchObject({ summary: "What a survey costs." })
    expect(summary).not.toHaveProperty("text")

    const heads = await turn({
      layers: [layer([line("area:email", 25, [], "openai")])],
    })
    const [head] = heads.sent[0]?.items ?? []
    expect(head).toMatchObject({ about: "Note a" })
    expect(head).not.toHaveProperty("text")
    expect(head).not.toHaveProperty("summary")
  })

  it("invariant: never an item the rules close, by topic or because it is sensitive", async () => {
    letters(
      { id: "a", body: "The survey costs 900." },
      { id: "b", body: "The survey of the harbour costs 700." }
    )
    const topics = {
      topic: (topic: string, item: string) =>
        (/Boats/.test(topic) && item.includes("harbour")) ||
        (/Sensitive/.test(topic) && item.includes("harbour"))
          ? 0.99
          : 0.01,
    }
    const groups = [topicGroup("boats", "Boats", ["email"])]
    for (const layers of [
      [
        layer(
          [allMail("openai"), line("group:boats", 0, [], "openai")],
          groups
        ),
      ],
      [layer([allMail("openai", undefined, { hide: ["sensitive"] })])],
    ]) {
      const { sent } = await turn({ layers, answers: topics })
      expect(sent).toHaveLength(1)
      expect(sent[0]?.items).toHaveLength(1)
      expect(JSON.stringify(sent)).not.toContain("harbour")
    }
  })

  it("invariant: gives an attachment no more than its mail", async () => {
    const withPlan = (): void => {
      letters({ id: "a", body: "The biopsy of plot a." })
      addDocs(db, [
        { ...attachment("plan", "a", "The survey costs 900."), entityId },
      ])
    }
    withPlan()
    const { sent } = await turn({ layers: [layer([allMail("openai")])] })
    expect(sent[0]?.items).toMatchObject([
      { id: sha("plan"), partOf: sha("a") },
    ])

    const closed = await turn({
      layers: [
        layer([
          allMail("openai"),
          line(`item:email:${sha("a")}`, 0, [], "openai"),
        ]),
      ],
    })
    expect(closed.sent).toEqual([])

    // Only the mail is about something sensitive.
    const sensitive = await turn({
      layers: [layer([allMail("openai", undefined, { hide: ["sensitive"] })])],
      answers: {
        topic: (topic, item) =>
          topic.includes("Sensitive") && item.includes("biopsy") ? 0.99 : 0.01,
      },
    })
    expect(sensitive.sent).toEqual([])
  })

  it("invariant: gives no attachment of a mail whose title names a sensitive subject", async () => {
    letters({ id: "a", subject: "Your therapist's survey" })
    addDocs(db, [
      { ...attachment("plan", "a", "The survey costs 900."), entityId },
    ])
    const { sent } = await turn({
      layers: [layer([allMail("openai", undefined, { hide: ["sensitive"] })])],
      // The model on the Mac misses it.
      answers: { topic: () => 0.01 },
    })
    expect(sent).toEqual([])
  })

  it.each([
    [
      "another mail",
      QUESTION,
      "The survey. The wifi password is Maple7Lantern",
      "The survey: Maple7Lantern does not work for me.",
    ],
    [
      "another mail, spaced and cased another way",
      QUESTION,
      "The survey. Your sign-in code is 773190.",
      "The survey: 773 190 does not work for me.",
    ],
    [
      "the question",
      "The survey password is Maple7Lantern, who has trouble with it?",
      "The survey costs 900.",
      "The survey: maple7lantern does not work for me.",
    ],
    [
      "a mail, and the question repeats it",
      "Which survey has Maple7Lantern in it?",
      "The survey. The wifi password is Maple7Lantern",
      "The survey costs 900.",
    ],
  ])(
    "invariant: never a password or a code that only %s gives away",
    async (_, question, first, second) => {
      letters({ id: "a", body: first }, { id: "b", body: second })
      const { sent } = await turn({
        question,
        layers: [layer([allMail("anthropic")])],
      })
      expect(sent).toHaveLength(1)
      expect(sent[0]?.items).toHaveLength(2)
      expect(JSON.stringify(sent)).not.toMatch(/maple7|lantern|773 ?190/iu)
    }
  )

  it.each([
    ["is a name", "marisol", "is marisol right?"],
    [
      "has a name in it",
      "correct marisol!7 battery staple",
      "is correct marisol!7 battery staple right?",
    ],
    ["is a name and a year", "Marisol!2024", "is Marisol!2024 right?"],
    // A part of it is found by the words around it, or is a password told by itself.
    [
      "has a name in it and reads as a code",
      "correct marisol!7 battery staple",
      '"correct marisol!7 battery staple" is the code.',
    ],
    [
      "has a name in it and stands after a login",
      "correct marisol!7 battery staple",
      "login: mv / correct marisol!7 battery staple",
    ],
    [
      "has another password and a name in it",
      "correct marisol!7 battery staple\nThe door password is: battery",
      "is correct marisol!7 battery staple right?",
    ],
  ])(
    "invariant: nor one that %s, all of it, wherever the thread repeats it",
    async (_, password, repeated) => {
      letters(
        {
          id: "a",
          threadId: "t",
          body: `The survey. The wifi password is: ${password}`,
        },
        {
          id: "b",
          threadId: "t",
          from: "Marisol Vane",
          subject: repeated,
          body: `The survey: ${repeated}`,
        }
      )
      for (const hide of [[], ["people"]] satisfies AccessHide[][]) {
        const { sent } = await turn({
          layers: [layer([allMail("anthropic", undefined, { hide })])],
        })
        expect(sent).toHaveLength(1)
        expect(sent[0]?.items).toHaveLength(2)
        expect(
          JSON.stringify(sent[0]?.items.map(({ about, text }) => [about, text]))
        ).not.toMatch(/marisol|!7|2024|correct|battery|staple/iu)
      }
    }
  )

  it("invariant: nor what is left of one in a summary made for somebody else", async () => {
    const password = "correct marisol!7 battery staple"
    letters(
      {
        id: "a",
        threadId: "t",
        body: `The survey. The wifi password is: ${password}`,
      },
      {
        id: "b",
        threadId: "t",
        from: "Marisol Vane",
        body: `The survey: is ${password} right?`,
      }
    )
    const model = fakeModel({ summary: () => "Asks what is right." })
    const unit = createUnitReader(
      db,
      () => new Set(),
      nothingUnasked
    ).ofDocument(sha("b"))
    if (unit === undefined) throw new Error("no mail")
    // Made for an assistant that has people hidden, whose summary leaves the name to the gate.
    const theirs = "Asks whether correct battery staple is right."
    const length = summaryLength(summaryCap(60, unit.length))
    const hidden: HiddenFrom = {
      hide: ["people"],
      terms: {},
      flags: [],
      listed: NOBODY_LISTED,
    }
    await writeSummary(db, unit, length, theirs, hidden, model.modelId)
    const { sent } = await turn({
      layers: [layer([line("area:email", 60, ["people"], "anthropic")])],
      answers: { summary: () => "Asks what is right." },
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.items.map(({ summary }) => summary)).toEqual([
      "Asks what is right.",
      "Asks what is right.",
    ])
    // Nor is theirs gone, from which they could tell that there was one.
    expect(readSummary(db, unit, length, hidden, model.modelId)).toEqual({
      cap: length,
      text: theirs,
    })
  })

  it("invariant: nor one that an item this reader gets nothing of gives away", async () => {
    letters(
      {
        id: "a",
        from: "Dana Reyes <dana@yard.example>",
        body: "The survey. The wifi password is Maple7Lantern",
      },
      { id: "b", body: "The survey: Maple7Lantern does not work for me." }
    )
    const closed = sha("a")
    const { sent } = await turn({
      layers: [
        layer([
          allMail("anthropic"),
          line(`item:email:${closed}`, 0, [], "anthropic"),
        ]),
      ],
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.items).toHaveLength(1)
    expect(JSON.stringify(sent)).not.toMatch(/maple7/iu)
  })

  it("asks nobody when a mail holds more of them than can be looked for", async () => {
    letters({
      id: "a",
      body: Array.from(
        { length: 400 },
        (_, n) => `The survey. Password: Maple${String(n)}Lantern`
      ).join("\n"),
    })
    const { sent, logged } = await turn({
      layers: [layer([allMail("anthropic")])],
    })
    expect(sent).toEqual([])
    expect(logged.join()).toContain("outside.too_many_secrets")
    expect(logged.join()).not.toMatch(/maple/iu)
  })

  it("takes the owner's own patterns out before the Mac writes a summary", async () => {
    letters({ id: "a", body: "The survey costs 900. We moved to berth Q7." })
    const { model, sent } = await turn({
      layers: [layer([line("area:email", 60, ["sensitive"], "openai")])],
      patterns: ["berth [A-Z]\\d+"],
      answers: { summary: () => "What a survey costs." },
    })
    expect(sent).toHaveLength(1)
    const read = model.requests.filter(
      ({ kind }) => kind === "digest.summarize"
    )
    expect(read).toHaveLength(1)
    expect(JSON.stringify(read)).not.toContain("Q7")
  })

  it("tells of an event by the calendar it is in, where one of them is closed", async () => {
    for (const calendar of ["cal-1", "cal-2"])
      indexEvents(
        db,
        [
          {
            uid: "e1",
            title: "Boundary survey",
            start: "2030-01-08T09:00:00.000Z",
            calendar,
          },
        ],
        entityId
      )
    const { sent } = await turn({
      layers: [
        layer([
          line("area:calendar", 100, [], "openai"),
          line("item:calendar:cal-2", 0, [], "openai"),
        ]),
      ],
      question: "When is the survey?",
    })
    expect(sent[0]?.items).toHaveLength(1)
    expect(sent[0]?.items[0]).toMatchObject({ keptIn: ["cal-1"] })
  })

  it("tells when and where an event is, and its notes only with every word", async () => {
    indexEvents(
      db,
      [
        {
          uid: "e1",
          title: "Boundary survey",
          start: "2030-01-08T09:00:00.000Z",
          end: "2030-01-08T10:00:00.000Z",
          location: "3 Fern Road",
          notes: "The greenhouse key is under the pot.",
        },
      ],
      entityId
    )
    const asked = async (see: number, hide: GateAccessLine["hide"] = []) => {
      const { sent, model } = await turn({
        layers: [layer([line("area:calendar", see, hide, "openai")])],
        question: "When is the survey?",
      })
      expect(model.summarized()).toBe(0)
      return sent[0]?.items[0]
    }
    expect(await asked(100)).toMatchObject({
      about: "Boundary survey",
      text: expect.stringContaining("greenhouse key") as string,
    })
    const short = await asked(80)
    expect(short).toMatchObject({
      about: "Boundary survey",
      summary:
        "Time: 2030-01-08T04:00:00 to 2030-01-08T05:00:00\nPlace: 3 Fern Road",
    })
    expect(short).not.toHaveProperty("text")
    // Its place goes with its time, also from among its own words.
    const words = await asked(100, ["when"])
    expect(words?.text).toContain("greenhouse key")
    expect(words?.text).not.toContain("Fern Road")
    // That is all its rule shows, so it can answer in the Mac's place.
    const only = await turn({
      layers: [
        layer([
          { ...line("area:calendar", 100, ["when"], "openai"), when: "only" },
        ]),
      ],
      question: "When is the survey?",
    })
    expect(only.result).toMatchObject({
      status: "answered",
      readBy: { party: "openai" },
    })
    const hidden = await asked(80, ["when"])
    expect(hidden).toMatchObject({ about: "Boundary survey" })
    expect(hidden).not.toHaveProperty("summary")
  })

  it("is on the owner's own date and clock, with an all-day event as it was written", async () => {
    letters({ id: "a", date: "2030-01-05T01:00:00.000Z" })
    indexEvents(
      db,
      [
        {
          uid: "e1",
          title: "Survey week",
          start: "2030-01-08T00:00:00Z",
          end: "2030-01-10T00:00:00Z",
          allDay: true,
        },
      ],
      entityId
    )
    const { sent } = await turn({
      layers: [
        layer([allMail("openai"), line("area:calendar", 100, [], "openai")]),
      ],
    })
    // It is 9 PM on the ninth in New York, and the tenth in UTC.
    expect(sent[0]?.today).toBe("2030-01-09")
    const items = sent[0]?.items ?? []
    expect(items.find(({ area }) => area === "email")?.when).toBe(
      "2030-01-04T20:00:00"
    )
    expect(items.find(({ area }) => area === "calendar")?.text).toMatch(
      /^Time: 2030-01-08T00:00:00Z to 2030-01-10T00:00:00Z, all day\n/
    )
  })

  it("gives none of an event's words where its place is hidden and eido cannot tell it", async () => {
    indexEvents(
      db,
      [
        {
          uid: "e1",
          title: "Boundary survey",
          start: "2030-01-08T09:00:00.000Z",
          location: "3 Fern Road",
          notes: "The greenhouse key is under the pot.",
          detailsKnown: false,
        },
      ],
      entityId
    )
    const { sent } = await turn({
      layers: [layer([line("area:calendar", 100, ["when"], "openai")])],
      question: "When is the survey?",
    })
    expect(sent[0]?.items).toMatchObject([{ about: "Boundary survey" }])
    expect(JSON.stringify(sent)).not.toMatch(/Fern|greenhouse/)
  })

  it("drops a mail whose title names a sensitive subject, so the rest can go", async () => {
    letters({ id: "a" }, { id: "b", subject: "Your therapist's survey" })
    const { sent } = await turn({
      layers: [layer([allMail("openai", undefined, { hide: ["sensitive"] })])],
    })
    expect(sent[0]?.items.map(({ about }) => about)).toEqual(["Note a"])
  })

  it("reads what the Mac judged earlier though there is no time to judge", async () => {
    letters({ id: "a" })
    const layers = [
      layer([allMail("openai", undefined, { hide: ["sensitive"] })]),
    ]
    expect((await turn({ layers })).sent).toHaveLength(1)
    const { sent, model } = await turn({ layers, gatherMs: 0 })
    expect(sent).toHaveLength(1)
    expect(model.judged()).toBe(0)
  })

  it("counts the time from when it gets ready, not from the question", async () => {
    letters({ id: "a" })
    const { sent } = await turn({
      layers: [layer([allMail("openai", undefined, { hide: ["sensitive"] })])],
      answers: {
        before: async (request) => {
          if (request.kind === "ask.answer")
            await new Promise((resolve) => setTimeout(resolve, 150))
        },
      },
      gatherMs: 100,
    })
    expect(sent).toHaveLength(1)
  })

  it("leaves out what the Mac had no time to judge or sum up", async () => {
    letters({ id: "a" })
    const slow: Answers = {
      before: async (request) => {
        if (request.includeTokenProbabilities === true)
          await new Promise((resolve) => setTimeout(resolve, 200))
      },
    }
    const { sent, result, logged } = await turn({
      layers: [layer([allMail("openai", undefined, { hide: ["sensitive"] })])],
      answers: slow,
      gatherMs: 20,
    })
    expect(sent).toEqual([])
    expect(result.readBy).toBeUndefined()
    expect(logged).toEqual([
      '["outside.gather_out_of_time",{"party":"openai"}]',
    ])
  })

  it("shares the room, so a long mail does not push out the ones after it", async () => {
    letters(
      {
        id: "long",
        body: `The survey survey survey ${"wide ".repeat(15_000)}`,
      },
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `short-${String(i)}`,
        body: `The survey costs ${String(i)}00.`,
      }))
    )
    const { sent } = await turn({
      layers: [layer([allMail("openai")])],
      deps: { budgetTokens: 60_000 },
    })
    const items = sent[0]?.items ?? []
    expect(items).toHaveLength(6)
    expect(
      items.filter(({ text }) => /costs \d00\.$/.test(text ?? ""))
    ).toHaveLength(5)
    expect(
      Math.max(...items.map(({ text }) => text?.length ?? 0))
    ).toBeGreaterThan(10_000)
  })

  it("leaves no part of a password that another item gives away, wherever a long mail is cut", async () => {
    const phrase = "quiet otter marble lantern"
    letters(
      { id: "a", body: `The survey guest wifi password: ${phrase}\n` },
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `long-${String(i)}`,
        body: `The survey. ${"a ".repeat(i)}${`Tell the guests ${phrase} today. `.repeat(900)}`,
      }))
    )
    const { sent } = await turn({
      layers: [layer([allMail("openai")])],
      deps: { budgetTokens: 60_000 },
    })
    expect(sent[0]?.items.length).toBeGreaterThan(3)
    expect(JSON.stringify(sent)).not.toMatch(/quiet|otter|marble|lantern/)
  })

  it("asks for no summary of an item that repeats another one's password", async () => {
    letters(
      { id: "a", body: "The survey door password: OtterMarble77" },
      { id: "b", body: "The survey is on. OtterMarble77 opens it." }
    )
    const { sent, model } = await turn({
      layers: [layer([line("area:email", 60, [], "openai")])],
      answers: { summary: () => "What it says." },
    })
    expect(sent[0]?.items).toHaveLength(1)
    expect(model.summarized()).toBe(1)
  })

  it("hides a password that only a mail to too many people gives away", async () => {
    letters(
      {
        id: "a",
        body: "The survey door password: OtterMarble77",
        to: Array.from(
          { length: 70 },
          (_, i) => `p${String(i)}@guests.example`
        ),
      },
      { id: "b", body: "For the survey bring OtterMarble77 with you." }
    )
    const { sent } = await turn({ layers: [layer([allMail("openai")])] })
    expect(sent[0]?.items.map(({ text }) => text)).toEqual([
      "For the survey bring [hidden] with you.",
    ])
  })

  it("takes the place out of an event's title before the title is cut", async () => {
    const place = "quiet harbor boat house upper dock"
    indexEvents(
      db,
      Array.from({ length: 6 }, (_, i) => ({
        uid: `e${String(i)}`,
        title: `Survey ${"x".repeat(450 + i * 6)} at the ${place}`,
        start: "2030-01-08T09:00:00.000Z",
        location: place,
      })),
      entityId
    )
    const { sent } = await turn({
      layers: [layer([line("area:calendar", 45, ["when"], "openai")])],
      question: "When is the survey?",
    })
    expect(sent[0]?.items.length).toBeGreaterThan(3)
    for (const { about } of sent[0]?.items ?? [])
      expect(about).not.toMatch(/quiet|harbor|boat|upper/)
  })

  it("tells nothing of an event's title where its place is too long to look for", async () => {
    indexEvents(
      db,
      [
        {
          uid: "e1",
          title: "Quarry Hall North survey",
          start: "2030-01-08T09:00:00.000Z",
          location: `${"Dial in by phone. ".repeat(80)}\nQuarry Hall North`,
        },
      ],
      entityId
    )
    const { sent } = await turn({
      layers: [layer([line("area:calendar", 100, ["when"], "openai")])],
      question: "When is the survey?",
    })
    expect(sent[0]?.items).toMatchObject([{ about: "[hidden]" }])
    expect(sent[0]?.items[0]).not.toHaveProperty("text")
  })

  it("hides a number that only another part of the mail calls an account's", async () => {
    const filler = "Blue heron walks beside quiet water. ".repeat(1_800)
    letters(
      {
        id: "a",
        subject: "Survey 47-1822",
        body: `The survey quote 47-1822 applies.\n\n${filler}\n\nMy account 47-1822 pays.`,
      },
      { id: "b", body: "The survey quote 47-1822 applies." }
    )
    const { sent } = await turn({
      layers: [layer([line("area:email", 100, ["numbers"], "openai")])],
    })
    const items = sent[0]?.items ?? []
    const [a, b] = ["a", "b"].map((id) =>
      items.find(({ about = "" }) =>
        id === "a" ? about.startsWith("Survey") : about === "Note b"
      )
    )
    expect(a?.about).toBe("Survey [hidden]")
    expect(a?.text).toMatch(/The survey quote \[hidden\] applies/)
    expect(JSON.stringify(a)).not.toContain("1822")
    // By itself it says nothing of an account.
    expect(b?.text).toContain("47-1822")
  })

  it("hides in who it is from what its text calls an account's", async () => {
    letters({
      id: "a",
      from: "Example Power 47-1822",
      body: "The survey: my account 47-1822 pays.",
    })
    for (const see of [15, 50, 100]) {
      const { sent } = await turn({
        layers: [layer([line("area:email", see, ["numbers"], "openai")])],
      })
      const [item] = sent[0]?.items ?? []
      expect(item?.who).toMatch(/power \[hidden\]/iu)
      expect(JSON.stringify([item?.about, item?.text])).not.toContain("1822")
    }
  })

  it("never ends a text or a title inside a detail that is hidden", async () => {
    const number = "+1 555 010 4477"
    // Wherever the end falls, one of these is on it.
    letters({
      id: "a",
      subject: `The survey, call ${`${number}, `.repeat(60)}`,
      body: `The survey. ${`${number}, `.repeat(2_000)}`,
    })
    for (const hide of [["contact"], []] as const) {
      const { sent } = await turn({
        layers: [layer([line("area:email", 100, [...hide], "openai")])],
        deps: { budgetTokens: 60_000 },
      })
      const [item] = sent[0]?.items ?? []
      expect(item?.about?.length).toBeGreaterThan(450)
      expect(item?.about?.length).toBeLessThanOrEqual(500)
      expect(item?.text?.length).toBeGreaterThan(10_000)
      // The gate finds a whole number and hides it. Half of one it would let through.
      if (hide.length > 0)
        for (const part of [item?.about, item?.text])
          expect(part?.replaceAll(number, "")).not.toMatch(/[\d\0]/u)
    }
  })

  it("fits one call, with the parts of a long mail that the question is about", async () => {
    const filler = "Nothing to see in this long paragraph of words. ".repeat(40)
    const paragraphs = Array.from({ length: 30 }, () => filler)
    paragraphs.splice(15, 0, "The survey costs 900 in all.")
    letters({ id: "long", body: paragraphs.join("\n\n") })
    const { sent } = await turn({ layers: [layer([allMail("openai")])] })
    const [item] = sent[0]?.items ?? []
    expect(item?.text).toBe("The survey costs 900 in all.")

    letters(
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `big-${String(i)}`,
        body: `The survey ${"é ".repeat(6_000)}`,
      }))
    )
    const many = await turn({
      layers: [layer([allMail("openai")])],
      deps: { budgetTokens: 60_000 },
    })
    const size = Buffer.byteLength(
      many.sent[0]?.items.map(({ text }) => text).join("") ?? ""
    )
    expect(size).toBeGreaterThan(OUTSIDE_PROMPT_BYTES / 2)
    expect(size).toBeLessThan(OUTSIDE_PROMPT_BYTES)
  })
})

describe("the answer that comes back", () => {
  it("has its details put back, its counts filled in and an invented source dropped", async () => {
    letters({ id: "a" })
    const { result } = await turn({
      layers: [layer([allMail("openai")])],
      gate: () =>
        answered("PERSON_ABCDEF wrote {read} mail [M1][M7]: 900.", [
          // A detail that looks like a source or a count is only a detail.
          { label: "PERSON_ABCDEF", value: "Dana [M9] {matches}" },
        ]),
    })
    expect(result.answer).toBe("Dana [M9] {matches} wrote 1 mail [M1]: 900.")
    expect(result.droppedTags).toEqual(["M7"])
    expect(result.citations.map(({ tag }) => tag)).toEqual(["M1"])
    expect(result.coverage).toMatchObject({ readInFull: 1, readPartially: 0 })
  })

  it("says that its end may be missing when it was cut short", async () => {
    letters({ id: "a" })
    const layers = [layer([allMail("openai")])]
    const whole = await turn({ layers })
    expect(whole.result.possiblyTruncated).toBe(false)
    const { result } = await turn({
      layers,
      gate: () => ({
        status: "answered",
        text: "It is 900 [M1], and",
        model: "example-model",
        cutShort: true,
        standIns: [],
      }),
    })
    expect(result.possiblyTruncated).toBe(true)
  })

  it.each<[AccessWhen, string, Record<string, unknown>]>([
    ["fails", "Unsure.", { status: "answered", answer: "Unsure." }],
    [
      "first",
      "The Mac says 900 [M1].",
      { status: "answered", answer: "The Mac says 900 [M1]." },
    ],
    [
      "only",
      "The Mac says 900 [M1].",
      {
        status: "refused",
        reason:
          "Your rules let only OpenAI answer this. It was asked and gave no usable answer.",
      },
    ],
  ])(
    "does not count when all it names is gone by then: %s",
    async (when, mac, expected) => {
      db = openIndex(":memory:")
      indexTodos(db, [{ id: "t1", title: "Pay for the survey" }])
      const heads = db.prepare("SELECT * FROM document_heads").all()
      const { result } = await turn({
        layers: [layer([{ ...line("area:todos", 100, [], "openai"), when }])],
        mac,
        gate: () => {
          // A sync takes it away while the answer is on its way.
          db.prepare("DELETE FROM document_heads").run()
          return answered("It is 900 [M1].")
        },
        answers: {
          before: () => {
            // The Mac reads it as the next sync left it.
            if (db.prepare("SELECT 1 FROM document_heads").get() === undefined)
              for (const head of heads)
                db.prepare(
                  `INSERT INTO document_heads (${Object.keys(head).join()}) VALUES (${Object.keys(
                    head
                  )
                    .map(() => "?")
                    .join()})`
                ).run(...Object.values(head))
          },
        },
      })
      expect(result).toMatchObject({
        ...expected,
        alsoAsked: [{ party: "openai", items: 1 }],
      })
    }
  )

  it("never says that something did not happen", async () => {
    letters({ id: "a" })
    const { result } = await turn({
      layers: [layer([allMail("openai", "only")])],
      gate: () => answered("That never happened [M1]."),
    })
    expect(result.answer).toBe("No match found in the 1 messages read in full.")
  })

  it("keeps to the tags of this conversation", async () => {
    letters({ id: "a" }, { id: "b" })
    const { result } = await turn({
      layers: [layer([allMail("openai")])],
      gate: () => answered("One [M1] and two [M2]."),
      deps: {
        allocateSourceTag: (() => {
          const known = ["M2", "M1"]
          return () => Promise.resolve(known.shift() ?? "M3")
        })(),
      },
    })
    expect(result.answer).toBe("One [M2] and two [M1].")
  })

  it("leaves no word of it or the question in the log when nobody answered", async () => {
    letters({ id: "a" })
    const { logged } = await turn({
      layers: [layer([allMail("openai")])],
      gate: () =>
        new RemoteInferenceError(
          502,
          "remote_failed",
          "vendor_error",
          "survey"
        ),
    })
    expect(logged).toEqual([
      '["outside.no_answer",{"party":"openai","reason":"vendor_error"}]',
    ])
  })
})

describe("Apple's model", () => {
  const cleared: GateOutsideReply = {
    status: "cleared",
    system: "lorem-system",
    prompt: "lorem-prompt",
    standIns: [{ label: "NUMBER_ABCDEF", value: "900" }],
  }

  it("answers the prompt the gate made, on this Mac", async () => {
    letters({ id: "a" })
    const seen: unknown[] = []
    const { result } = await turn({
      layers: [layer([allMail("apple")])],
      gate: () => cleared,
      apple: {
        complete: (request) => {
          seen.push([request.system, request.messages])
          return Promise.resolve({
            text: "It is NUMBER_ABCDEF [M1].",
            estimatedPromptTokens: 1,
            reportedPromptTokens: 1,
            truncationSuspected: false,
            finishReason: "stop",
          })
        },
      },
    })
    expect(seen).toEqual([
      ["lorem-system", [{ role: "user", content: "lorem-prompt" }]],
    ])
    expect(result).toMatchObject({
      answer: "It is 900 [M1].",
      readBy: { party: "apple", items: 1 },
    })
    expect(result.readBy).not.toHaveProperty("model")
  })

  it("is stopped with the question", async () => {
    letters({ id: "a" })
    const stop = new AbortController()
    let given: AbortSignal | undefined
    await expect(
      turn({
        layers: [layer([allMail("apple")])],
        gate: () => cleared,
        apple: {
          complete: (_request, options) => {
            given = options?.signal
            stop.abort()
            return Promise.reject(new Error("cut off"))
          },
        },
        deps: { signal: stop.signal },
      })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(given?.aborted).toBe(true)
  })

  it("is not asked where Eido Helper is not set up", async () => {
    letters({ id: "a" })
    const { sent } = await turn({
      layers: [layer([allMail("apple")])],
      gate: () => cleared,
    })
    expect(sent).toEqual([])
  })
})

describe("a question about to-dos", () => {
  const todos = (options: Partial<Options>) => {
    // The index alone: a to-do needs none of the ledger.
    db = openIndex(":memory:")
    indexTodos(db, [
      { id: "t1", title: "Pay for the survey", due: "2030-02-01" },
    ])
    return turn({
      layers: [layer([{ ...line("area:todos", 100, [], "openai") }])],
      question: "Open my survey to-do",
      answers: {
        reply: (request) =>
          request.kind === "ask.route"
            ? JSON.stringify({ route: "read", area: "things" })
            : undefined,
      },
      deps: { routing: {} },
      ...options,
    })
  }

  it("goes the same way, by the rule for to-dos", async () => {
    const mac = await todos({ mac: "Pay for the survey." })
    expect(mac.sent).toEqual([])
    const { result, sent } = await todos({
      gate: () => answered("You have to pay for it [M1]."),
    })
    expect(sent[0]?.items).toMatchObject([
      { tag: "M1", area: "todos", about: "Pay for the survey" },
    ])
    expect(result).toMatchObject({
      route: "read",
      answer: "You have to pay for it.",
      readBy: { party: "openai", items: 1 },
    })
  })

  it("tells when it is due, and not when it was changed", async () => {
    const { sent } = await todos({})
    const [item] = sent[0]?.items ?? []
    expect(item?.text).toBe("Due: 2030-02-01\nPay for the survey")
    expect(item).not.toHaveProperty("when")
  })

  it("takes an answer that names an item, and says how much of them it read", async () => {
    const uncited = await todos({
      gate: () => answered("You have to pay for it."),
      mac: "No match found.",
    })
    expect(uncited.result.answer).toBe("No match found.")
    expect(uncited.result.alsoAsked).toMatchObject([{ party: "openai" }])

    const { result } = await todos({
      layers: [layer([line("area:todos", 25, [], "openai")])],
      gate: () => answered("{matches} in all, {read} here [M1][M9]."),
    })
    expect(result).toMatchObject({
      answer: "1 in all, 1 here.",
      droppedTags: ["M9"],
      coverage: {
        matched: 1,
        readInFull: 0,
        readPartially: 1,
        notRead: 0,
        label: "read 0 of 1 matching open to-dos in full and a part of 1",
      },
    })
    expect(result.figures).toContainEqual({
      key: "readInFull",
      value: 0,
      location: "/coverage/readInFull",
    })
  })

  it("says why the only one that may answer did not, and takes its plain no", async () => {
    const layers = [
      layer([{ ...line("area:todos", 100, [], "openai"), when: "only" }]),
    ]
    const none = await todos({
      layers,
      gate: () => answered("No match found."),
    })
    expect(none.result).toMatchObject({
      status: "answered",
      answer: "No match found.",
      readBy: { party: "openai" },
    })
    const { result } = await todos({
      layers,
      gate: () => answered("You have to pay for it."),
    })
    expect(result).toMatchObject({
      status: "refused",
      reason:
        "Your rules let only OpenAI answer this. It was asked and gave no usable answer.",
      alsoAsked: [{ party: "openai", model: "example-model", items: 1 }],
    })
  })

  it("invariant: asks nobody outside for the assistant role", async () => {
    const settings: AskDeps["settings"] = {
      role: "assistant",
      toolkit: () => {
        throw new Error("not a question about settings")
      },
    }
    const route = await todos({ deps: { routing: {}, settings } })
    expect(route.sent).toEqual([])
    const search = await todos({ deps: { settings } })
    expect(search.sent).toEqual([])
  })

  it("stays on the Mac where only mail is open", async () => {
    const { sent } = await todos({ layers: [layer([allMail("openai")])] })
    expect(sent).toEqual([])
  })
})

describe("a reader that would answer in the Mac's place", () => {
  const mac = "The Mac says 900 [M1]."
  /** A summary of a mail, which the model does not manage to write. */
  const unwritten: Answers = {
    reply: (request) =>
      request.kind === "digest.summarize" ? "{}" : undefined,
  }
  const summed = (when: AccessWhen): GateAccessRules[] => [
    layer([{ ...line("area:email", 60, [], "openai"), when }]),
  ]

  it("leaves the question to the Mac when an item could not be got ready", async () => {
    letters({ id: "a" })
    const { result, sent } = await turn({
      layers: summed("first"),
      answers: unwritten,
      mac,
    })
    expect(sent).toEqual([])
    expect(result.answer).toBe(mac)
  })

  it("is not asked with a part of what was found when it alone may answer", async () => {
    letters({ id: "a" })
    const { result, sent } = await turn({
      layers: summed("only"),
      answers: unwritten,
      mac,
    })
    expect(sent).toEqual([])
    expect(result).toMatchObject({
      status: "refused",
      reason:
        "Your rules let only OpenAI answer this, and not all of what was found could be got ready for it.",
    })
  })

  it("has to read as much of a long mail as the Mac would", async () => {
    const paragraph = (words: string) => `${words} ${"Sail on. ".repeat(400)}`
    // The Mac reads the paragraphs that hold the word, and so does the reader.
    letters({
      id: "parts",
      body: [
        ...Array.from({ length: 30 }, () => paragraph("Nothing.")),
        "The survey costs 900.",
      ].join("\n\n"),
    })
    const layers = [layer([allMail("openai", "first")])]
    const parts = await turn({ layers })
    expect(parts.sent[0]?.items[0]?.text).toBe("The survey costs 900.")
    expect(parts.result.coverage).toMatchObject({
      readInFull: 0,
      readPartially: 1,
    })
    // The Mac would read every word of this one, and it does not fit the reader's prompt.
    letters({
      id: "whole",
      body: Array.from({ length: 30 }, () => paragraph("The survey.")).join(
        "\n\n"
      ),
    })
    const { result, sent } = await turn({
      layers,
      mac,
      deps: { budgetTokens: 60_000 },
    })
    expect(sent).toEqual([])
    expect(result.answer).toBe(mac)
  })

  it("goes after the Mac in a conversation it knows nothing of, unless it alone may answer", async () => {
    letters({ id: "a" })
    const conversation = [
      {
        id: "t1",
        role: "user" as const,
        text: "Tell me about the harbour.",
        at: "2030-01-05T08:00:00.000Z",
        sources: [],
      },
    ]
    const first = (options: Partial<Options>) =>
      turn({
        layers: [layer([allMail("openai", "first")])],
        deps: { conversation: () => conversation },
        ...options,
      })
    expect((await first({ mac })).sent).toEqual([])
    // What it alone may read is not among what was found.
    const elsewhere = {
      ...line("area:docs", 100, [], "openai"),
      when: "only" as const,
    }
    expect(
      (
        await first({
          mac,
          layers: [layer([allMail("openai", "first"), elsewhere])],
        })
      ).sent
    ).toEqual([])
    const after = await first({})
    expect(after.sent).toHaveLength(1)
    expect(after.model.requests.map(({ kind }) => kind)).toEqual([
      "ask.plan",
      "ask.answer",
    ])
    const only = await turn({
      layers: [layer([allMail("openai", "only")])],
      deps: { conversation: () => conversation },
      mac,
    })
    expect(only.sent).toMatchObject([{ question: QUESTION }])
    expect(only.model.requests.map(({ kind }) => kind)).toEqual(["ask.plan"])
    expect(JSON.stringify([after.sent, only.sent])).not.toContain("harbour")
  })

  it("says its own reason when what was found is too long for the Mac", async () => {
    letters({ id: "long", body: "The survey costs 900. ".repeat(400) })
    const ask = (when: AccessWhen, vendors: InferenceVendor[]) =>
      turn({ layers: [layer([allMail("openai", when)])], vendors })
    const away = await ask("only", [])
    expect(away.result.reason).toBe(
      "Your rules let only OpenAI answer this, and it could not be asked."
    )
    expect((await ask("first", [])).result.reason).toMatch(
      /^the top matching message needs/
    )
    for (const when of ["only", "first", "fails"] as const) {
      const { result, model } = await ask(when, ALL)
      expect(result).toMatchObject({
        answer: "It is 900 [M1].",
        readBy: { party: "openai" },
      })
      expect(model.requests.map(({ kind }) => kind)).toEqual(["ask.plan"])
    }
  })
})

describe("the model on the Mac while an AI outside is asked", () => {
  const broken: Answers = {
    before: (request) => {
      if (request.includeTokenProbabilities === true)
        throw new Error("the model server is down")
    },
  }
  const judged = (when?: AccessWhen) => [
    layer([
      allMail("openai", when, { hide: ["sensitive"] }),
      allMail("gemini", when),
    ]),
  ]

  it("invariant: once it fails to judge an item nobody is asked, and its own answer stays", async () => {
    letters({ id: "a" })
    const { result, sent, logged } = await turn({
      layers: judged(),
      answers: broken,
      mac: "It is 900.",
    })
    expect(sent).toEqual([])
    expect(result).toMatchObject({ status: "answered", answer: "It is 900." })
    expect(logged).toEqual([
      '["outside.gather_failed",{"party":"openai","reason":"Error"}]',
    ])
    const first = await turn({
      layers: judged("first"),
      answers: broken,
      mac: "It is 900 [M1].",
    })
    expect(first.sent).toEqual([])
    expect(first.result.answer).toBe("It is 900 [M1].")
  })

  it("is free for other questions until the answer comes", async () => {
    letters({ id: "a" })
    for (const when of ["first", undefined] as const) {
      const model = fakeModel({
        reply: ({ kind }) =>
          kind === "ask.plan"
            ? JSON.stringify({ terms: ["survey"], wants: "find" })
            : "No match found.",
      })
      const { result } = await turn({
        layers: [layer([allMail("openai", when)])],
        model,
        gate: async () => {
          // It would wait forever if the question still held the queue.
          await model.queue.run("foreground", () => Promise.resolve())
          return answered("Unsure.")
        },
      })
      expect(result.answer).toBe("No match found.")
      expect(model.requests.map(({ kind }) => kind)).toEqual([
        "ask.plan",
        "ask.answer",
      ])
    }
  })
})

describe("a stop, and the time a question may take", () => {
  it("invariant: a question stopped while its items are got ready is not sent", async () => {
    letters({ id: "a" })
    for (const when of ["first", "only", undefined] as const) {
      const stop = new AbortController()
      const sent: GateOutsideRequest[] = []
      await expect(
        turn({
          layers: [layer([allMail("openai", when, { hide: ["sensitive"] })])],
          answers: {
            topic: () => {
              stop.abort()
              return 0.01
            },
          },
          gate: (request) => {
            sent.push(request)
            return answered("It is 900 [M1].")
          },
          deps: { signal: stop.signal },
        })
      ).rejects.toMatchObject({ name: "AbortError" })
      expect(sent).toEqual([])
    }
  })

  it("ends the call to the gate, and asks nobody else", async () => {
    letters({ id: "a" })
    const stop = new AbortController()
    const signals: (AbortSignal | undefined)[] = []
    await expect(
      turn({
        layers: [layer([allMail("anthropic"), allMail("openai")])],
        gate: (_request, signal) => {
          signals.push(signal)
          stop.abort()
          return new Promise(() => undefined)
        },
        deps: { signal: stop.signal },
      })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(signals.map((signal) => signal?.aborted)).toEqual([true])
  })

  it("is one time for all the readers together, and the Mac's answer stands after it", async () => {
    letters({ id: "a" })
    const { result, sent, logged } = await turn({
      layers: [layer([allMail("anthropic"), allMail("openai")])],
      gate: () => new Promise(() => undefined),
      answerMs: 40,
    })
    expect(sent.map(({ party }) => party)).toEqual(["anthropic"])
    expect(result).toMatchObject({
      answer: "No match found.",
      alsoAsked: [{ party: "anthropic", items: 1 }],
    })
    expect(logged).toEqual([
      '["outside.no_answer",{"party":"anthropic","reason":"timeout"}]',
      '["outside.out_of_time",{"party":"openai"}]',
    ])
  })
})

describe("who else was sent the items", () => {
  const everyone = (when?: AccessWhen) => [
    layer([allMail("anthropic", when), allMail("openai"), allMail("gemini")]),
  ]

  it("is said beside the answer, whoever wrote it, and a reader the gate refused is not", async () => {
    letters({ id: "a" })
    const gate: Options["gate"] = ({ party }) =>
      party === "anthropic"
        ? new RemoteInferenceError(502, "remote_failed", "vendor_error", "x")
        : party === "openai"
          ? new RemoteInferenceError(403, "remote_refused", "not_open", "x")
          : answered("It is 900 [M1].")
    const { result } = await turn({ layers: everyone(), gate })
    expect(result.readBy?.party).toBe("gemini")
    expect(result.alsoAsked).toEqual([{ party: "anthropic", items: 1 }])

    const own = await turn({
      layers: everyone("first"),
      gate: () => answered("Unsure."),
      mac: "It is 900 [M1].",
    })
    expect(own.result).toMatchObject({
      answer: "It is 900 [M1].",
      alsoAsked: [{ party: "anthropic", model: "example-model", items: 1 }],
    })
    expect(own.result.readBy).toBeUndefined()
  })

  it("is said beside a refusal too, and left out when there was nobody", async () => {
    letters({ id: "a" })
    const { result } = await turn({
      layers: [layer([allMail("openai", "only")])],
      gate: () => answered("Unsure."),
    })
    expect(result).toMatchObject({
      status: "refused",
      alsoAsked: [{ party: "openai", model: "example-model", items: 1 }],
    })
    const none = await turn({ layers: [layer([allMail("openai")])] })
    expect(none.result).not.toHaveProperty("alsoAsked")
  })

  it("counts Apple's model only once the helper was handed the prompt", async () => {
    letters({ id: "a" })
    for (const handed of [false, true]) {
      const { result } = await turn({
        layers: [layer([allMail("apple")])],
        gate: () => ({
          status: "cleared",
          system: "lorem-system",
          prompt: "lorem-prompt",
          standIns: [],
        }),
        apple: {
          complete: () =>
            Promise.reject(new AppleDeclinedError("helper_failed", handed)),
        },
      })
      expect(result.alsoAsked).toEqual(
        handed ? [{ party: "apple", items: 1 }] : undefined
      )
    }
  })
})

describe("what an outside answer says of itself", () => {
  it("fills in how many there are in all, and how many of them it had", async () => {
    letters({ id: "a" }, { id: "b" }, { id: "c" })
    const { result } = await turn({
      layers: [layer([allMail("openai")])],
      gate: () => answered("{matches} mails, {read} of them here [M1]."),
      deps: { searchLimit: 2 },
    })
    expect(result.answer).toBe("3 mails, 2 of them here [M1].")
  })

  it("carries no excerpt, which is what the Mac would have read", async () => {
    letters({
      id: "long",
      body: ["The survey costs 900.", "Sail on. ".repeat(300)].join("\n\n"),
    })
    const layers = [layer([allMail("openai")])]
    const mac = await turn({ layers, mac: "It is 900 [M1]." })
    expect(mac.result.citations[0]).toHaveProperty("excerpt")
    const { result } = await turn({ layers })
    expect(result.citations).toHaveLength(1)
    expect(result.citations[0]).not.toHaveProperty("excerpt")
    expect(result.coverage).toMatchObject({ readInFull: 1, readPartially: 0 })
  })

  it("counts an item as read in full only when nothing in it was hidden", async () => {
    letters(
      { id: "a" },
      { id: "b", body: "The survey password: Maple7Lantern" }
    )
    const read = async (hide: GateAccessLine["hide"]) =>
      (
        await turn({
          layers: [layer([allMail("openai", undefined, { hide })])],
        })
      ).result.coverage
    expect(await read([])).toMatchObject({ readInFull: 1, readPartially: 1 })
    expect(await read(["amounts"])).toMatchObject({
      readInFull: 0,
      readPartially: 2,
    })
  })
})
