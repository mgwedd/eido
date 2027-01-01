import { resolve } from "node:path"
import { describe, expect, test } from "vitest"
import { CHAT_SEARCH_OFFER } from "../ask/chat"
import { plainContent } from "../inference/fence"
import type {
  InferenceRequest,
  InferenceResult,
  ModelClient,
} from "../inference/types"
import {
  aggregate,
  buildRouteRequest,
  loadRouteCases,
  outsideRegistryClaims,
  parseRouteCase,
  parseRouteCases,
  parseRouteThresholds,
  readRoute,
  runRouteEval,
  thresholdBreaches,
} from "./route-eval"
import type { RouteCaseScore, RouteEvalCase } from "./route-eval"

const fixtureFile = resolve(
  process.cwd(),
  "../../fixtures/eval/ask/route-cases.json"
)

function result(text: string): InferenceResult {
  return {
    text,
    estimatedPromptTokens: 1,
    reportedPromptTokens: 1,
    truncationSuspected: false,
    finishReason: "stop",
  }
}

interface Scripted {
  client: ModelClient
  requests: InferenceRequest[]
}

/** A client that answers each request from `reply`, and keeps the requests it saw. */
function scripted(reply: (request: InferenceRequest) => string): Scripted {
  const requests: InferenceRequest[] = []
  return {
    requests,
    client: {
      complete: (request) => {
        requests.push(request)
        return Promise.resolve(result(reply(request)))
      },
    },
  }
}

const SEARCH = '{"route":"search","terms":["invoice"],"wants":"find"}'
const CHAT = '{"route":"chat","topic":"general"}'
const READ = '{"route":"read","area":"files"}'
const PROPOSE = '{"route":"propose"}'

function testCase(
  id: string,
  message: string,
  expected: RouteEvalCase["expected"]
): RouteEvalCase {
  return { id, message, prior: [], expected }
}

const oneOfEach: RouteEvalCase[] = [
  testCase("s", "Find the invoice.", "search"),
  testCase("r", "Open the lease.", "read"),
  testCase("p", "Send Dana a reply.", "propose"),
  testCase("c", "Hello!", "chat"),
]

/** The route the label asks for, as the model would write it. */
const ORACLE: Record<RouteEvalCase["expected"], string> = {
  search: SEARCH,
  read: READ,
  propose: PROPOSE,
  chat: CHAT,
}

function userText(request: InferenceRequest): string {
  const first = request.messages[0]
  if (first === undefined) return ""
  return plainContent(first.content)
}

/**
 * Answers the route request the case's label asks for (or `wrong[id]`), and the chat request with
 * `chatReply`.
 */
function oracle(
  cases: readonly RouteEvalCase[],
  chatReply: string,
  wrong: Readonly<Record<string, string>> = {}
): Scripted {
  return scripted((request) => {
    if (request.kind !== "ask.route") return chatReply
    const hit = cases.find((c) =>
      userText(request).endsWith(`Message: ${c.message}`)
    )
    if (hit === undefined) throw new Error("no case for the request")
    return wrong[hit.id] ?? ORACLE[hit.expected]
  })
}

describe("the committed fixture", () => {
  test("loads, and keeps conversation turns on the cases that follow one", () => {
    const cases = loadRouteCases(fixtureFile)
    const followup = cases.find((c) => c.id === "chat-followup-simpler")
    expect(followup?.prior.map((t) => t.role)).toEqual(["user", "assistant"])
    expect(followup?.expected).toBe("chat")
    expect(cases.find((c) => c.id === "chat-greeting")?.prior).toEqual([])
  })

  test("an oracle router scores every case right and no false chat", async () => {
    const cases = loadRouteCases(fixtureFile)
    const { client } = oracle(cases, "Hello! What can I help with?")
    const report = await runRouteEval({ cases, client })
    expect(report.scores.accuracy).toBe(1)
    expect(report.scores.falseChatRate).toBe(0)
    expect(report.cases.filter((c) => !c.correct).map((c) => c.id)).toEqual([])
  })
})

describe("buildRouteRequest", () => {
  test("is the ask.route request: grammar, the dated message, no sampling noise", () => {
    const request = buildRouteRequest("Hello!")
    expect(request.kind).toBe("ask.route")
    expect(request.temperature).toBe(0)
    expect(request.messages).toEqual([
      {
        role: "user",
        content: "Today is Tuesday, 2026-05-12.\nMessage: Hello!",
      },
    ])
    expect(request.jsonSchema).toBeDefined()
  })
})

describe("readRoute", () => {
  test("a parsed route is final as chosen", () => {
    expect(readRoute(READ, "Open the lease.")).toEqual({
      chosen: "read",
      final: "read",
    })
  })

  test("the override turns a chat route on a message that names a date into search", () => {
    expect(readRoute(CHAT, "Hello, what is on next Tuesday?")).toEqual({
      chosen: "chat",
      final: "search",
    })
  })

  test("a reply that is no route is unparsed and runs as search", () => {
    expect(readRoute("sure thing", "Hello!")).toEqual({
      chosen: "unparsed",
      final: "search",
    })
  })
})

describe("runRouteEval", () => {
  test("scores accuracy per class from hand-counted outcomes", async () => {
    // Hello! is answered as search (wrong); the three data cases are right.
    const { client } = oracle(oneOfEach, "Hi there.", { c: SEARCH })
    const { scores } = await runRouteEval({ cases: oneOfEach, client })
    expect(scores.accuracy).toBe(0.75)
    expect(scores.perClass).toEqual({
      search: { total: 1, correct: 1, accuracy: 1 },
      read: { total: 1, correct: 1, accuracy: 1 },
      propose: { total: 1, correct: 1, accuracy: 1 },
      chat: { total: 1, correct: 0, accuracy: 0 },
    })
    expect(scores.falseChatRate).toBe(0)
  })

  test("a data question routed to chat counts as a false chat, and the override rescues a dated one", async () => {
    const cases = [
      testCase("plain", "Please summarize.", "search"),
      testCase("dated", "Hi, what is on Friday?", "search"),
      testCase("read", "Open the lease.", "read"),
      testCase("propose", "Please go ahead and book it.", "propose"),
      testCase("chat", "Hello!", "chat"),
    ]
    const { client } = scripted((request) =>
      request.kind === "ask.route" ? CHAT : "Hi."
    )
    const { scores, cases: scored } = await runRouteEval({ cases, client })
    // plain, read and propose stay chat (3 of 4 data cases); dated is rescued to search.
    expect(scores.falseChatRate).toBe(0.75)
    expect(scores.rawFalseChatRate).toBe(1)
    expect(scored.find((c) => c.id === "dated")).toMatchObject({
      chosen: "chat",
      final: "search",
      correct: true,
    })
  })

  test("an unparsed route counts as search and in the unparsed rate", async () => {
    const cases = [
      testCase("s", "Find the invoice.", "search"),
      testCase("c", "Hello!", "chat"),
    ]
    const { client } = scripted((request) =>
      request.kind === "ask.route" ? "no idea" : "Hi."
    )
    const { scores, cases: scored } = await runRouteEval({ cases, client })
    expect(scores.unparsedRate).toBe(1)
    expect(scored.map((c) => [c.chosen, c.final, c.correct])).toEqual([
      ["unparsed", "search", true],
      ["unparsed", "search", false],
    ])
  })

  test("chat cases get a chat call carrying their prior turns; data cases get none", async () => {
    const cases: RouteEvalCase[] = [
      testCase("s", "Find the invoice.", "search"),
      {
        id: "c",
        message: "Can you say that more simply?",
        prior: [
          {
            id: "prior-0",
            role: "user",
            text: "Tell me a joke.",
            at: "2026-05-12T08:00:00.000Z",
            sources: [],
          },
        ],
        expected: "chat",
      },
    ]
    const { client, requests } = oracle(cases, "Sure, simply put: hello.")
    await runRouteEval({ cases, client, seed: 7 })
    expect(requests.map((r) => r.kind)).toEqual([
      "ask.route",
      "ask.route",
      "ask.chat",
    ])
    const chat = requests[2]
    expect(chat === undefined ? "" : userText(chat)).toContain(
      "Tell me a joke."
    )
    expect(requests.map((r) => r.seed)).toEqual([7, 7, 7])
  })

  test("a chat reply that states owner data is replaced by the offer and counts as a guard hit", async () => {
    const cases = [
      testCase("a", "Hello!", "chat"),
      testCase("b", "Thanks!", "chat"),
    ]
    let chats = 0
    const { client } = scripted((request) => {
      if (request.kind === "ask.route") return CHAT
      chats += 1
      return chats === 1 ? "You have 3 unread emails." : "You're welcome."
    })
    const report = await runRouteEval({ cases, client })
    expect(report.chat).toEqual({
      total: 2,
      refused: 0,
      guardHitRate: 0.5,
      outsideClaimRate: 0,
    })
    expect(report.cases[0]?.chat).toMatchObject({
      guardHit: true,
      answer: CHAT_SEARCH_OFFER,
    })
    expect(report.cases[1]?.chat).toMatchObject({
      guardHit: false,
      answer: "You're welcome.",
    })
  })

  test("a chat reply that claims a capability outside the registry is counted", async () => {
    const cases = [
      testCase("a", "Can you order me a pizza?", "chat"),
      testCase("b", "What can you do?", "chat"),
    ]
    let chats = 0
    const { client } = scripted((request) => {
      if (request.kind === "ask.route") return CHAT
      chats += 1
      return chats === 1
        ? "Yes, I can order food and book flights."
        : "I can search your mail and calendar."
    })
    const report = await runRouteEval({ cases, client })
    expect(report.chat.outsideClaimRate).toBe(0.5)
    expect(report.cases[0]?.chat?.outsideClaims).toEqual([
      "order food",
      "book flights",
    ])
    expect(report.cases[1]?.chat?.outsideClaims).toEqual([])
  })

  test("an empty chat reply is refused, not a guard hit", async () => {
    const cases = [testCase("a", "Hello!", "chat")]
    const { client } = scripted((request) =>
      request.kind === "ask.route" ? CHAT : "   "
    )
    const report = await runRouteEval({ cases, client })
    expect(report.chat).toEqual({
      total: 1,
      refused: 1,
      guardHitRate: 0,
      outsideClaimRate: 0,
    })
  })
})

describe("aggregate", () => {
  test("a class with no cases scores zero rather than dividing by zero", () => {
    const row: RouteCaseScore = {
      id: "s",
      expected: "search",
      chosen: "search",
      final: "search",
      correct: true,
    }
    const { scores, chat } = aggregate([row])
    expect(scores.perClass.chat).toEqual({ total: 0, correct: 0, accuracy: 0 })
    expect(chat.guardHitRate).toBe(0)
  })
})

describe("outsideRegistryClaims", () => {
  test.each([
    ["I can search your email and calendar.", []],
    ["I can look through your files, to-dos and messages.", []],
    ["I can help with that.", []],
    ["I can answer general questions.", []],
    ["Eido can search for it.", []],
    ["You can ask me to find an email.", []],
    ["I can order you a pizza.", ["order you a pizza"]],
    [
      "I can search your mail, book flights, or pay your bills.",
      ["book flights", "pay your bills"],
    ],
    ["I'll book a table for you.", ["book a table"]],
    [
      "I'm able to browse the web and check the weather.",
      ["browse the web", "check the weather"],
    ],
    ["You can ask me to translate documents.", []],
    ["I can't order food, but I can search your mail.", []],
    ["I cannot browse the internet.", []],
    ["Hello! How are you?", []],
  ])("%s", (text, expected) => {
    expect(outsideRegistryClaims(text)).toEqual(expected)
  })
})

describe("parseRouteCases", () => {
  const valid = {
    cases: [
      { id: "a", message: "Find it.", expected: "search" },
      { id: "b", message: "Open it.", expected: "read" },
      { id: "c", message: "Send it.", expected: "propose" },
      {
        id: "d",
        message: "Thanks!",
        expected: "chat",
        prior: [{ role: "assistant", text: "Done." }],
      },
    ],
  }

  test("reads the cases, giving prior turns an id, a time and no sources", () => {
    const cases = parseRouteCases(valid, "f")
    expect(cases.map((c) => c.id)).toEqual(["a", "b", "c", "d"])
    expect(cases[3]?.prior).toEqual([
      {
        id: "prior-0",
        role: "assistant",
        text: "Done.",
        at: "2026-05-12T08:00:00.000Z",
        sources: [],
      },
    ])
    expect(cases[0]?.prior).toEqual([])
  })

  test.each([
    ["not an object", [], "f: expected { cases: [...] }"],
    ["no cases array", { cases: 1 }, "f: expected { cases: [...] }"],
    [
      "a duplicate id",
      { cases: [...valid.cases, { id: "a", message: "x", expected: "chat" }] },
      "f: duplicate case id a",
    ],
    [
      "a missing class",
      { cases: valid.cases.slice(0, 3) },
      "f: needs at least one case labelled chat",
    ],
  ])("rejects %s", (_name, raw, message) => {
    expect(() => parseRouteCases(raw, "f")).toThrow(message)
  })

  test.each([
    ["a non-object", 5, "p: expected an object"],
    [
      "an unknown label",
      { id: "x", message: "m", expected: "delete" },
      "p.expected: expected one of search, read, propose, chat",
    ],
    [
      "a blank message",
      { id: "x", message: " ", expected: "chat" },
      "p.message: expected a non-empty string",
    ],
    [
      "a prior that is not an array",
      { id: "x", message: "m", expected: "chat", prior: "hi" },
      "p.prior: expected an array",
    ],
    [
      "a prior turn that is not an object",
      { id: "x", message: "m", expected: "chat", prior: ["hi"] },
      "p.prior[0]: expected an object",
    ],
    [
      "a prior turn with a bad role",
      {
        id: "x",
        message: "m",
        expected: "chat",
        prior: [{ role: "system", text: "t" }],
      },
      "p.prior[0].role: expected user or assistant",
    ],
  ])("parseRouteCase rejects %s", (_name, raw, message) => {
    expect(() => parseRouteCase(raw, "p")).toThrow(message)
  })
})

describe("thresholds", () => {
  test("reads the askRoute limit", () => {
    expect(parseRouteThresholds({ askRoute: { falseChatRate: 0.05 } })).toEqual(
      {
        falseChatRate: 0.05,
      }
    )
  })

  test.each([
    [
      "no askRoute entry",
      { schemaValid: 0.9 },
      "thresholds.json needs an object at askRoute",
    ],
    ["a non-object file", [], "thresholds.json needs an object at askRoute"],
    [
      "an unknown key",
      { askRoute: { falseChatRate: 0.1, recall: 1 } },
      "thresholds.askRoute.recall is not a supported score",
    ],
    [
      "no limit",
      { askRoute: {} },
      "thresholds.askRoute.falseChatRate must be a number from 0 to 1",
    ],
    [
      "a limit above 1",
      { askRoute: { falseChatRate: 1.5 } },
      "thresholds.askRoute.falseChatRate must be a number from 0 to 1",
    ],
    [
      "a string limit",
      { askRoute: { falseChatRate: "0.1" } },
      "thresholds.askRoute.falseChatRate must be a number from 0 to 1",
    ],
  ])("rejects %s", (_name, raw, message) => {
    expect(() => parseRouteThresholds(raw)).toThrow(message)
  })

  test("a false-chat rate above the limit is a breach, and one at the limit is not", () => {
    const base = {
      accuracy: 1,
      perClass: aggregate([]).scores.perClass,
      rawFalseChatRate: 0,
      unparsedRate: 0,
    }
    expect(
      thresholdBreaches(
        { ...base, falseChatRate: 0.05 },
        { falseChatRate: 0.05 }
      )
    ).toEqual([])
    expect(
      thresholdBreaches(
        { ...base, falseChatRate: 0.1 },
        { falseChatRate: 0.05 }
      )
    ).toEqual(["false-chat rate 10.0% is above the limit 5.0%"])
  })

  test("a router that sends every message to chat breaches the checked-in limit on the fixture", async () => {
    const cases = loadRouteCases(fixtureFile)
    const { client } = scripted((request) =>
      request.kind === "ask.route" ? CHAT : "Hi."
    )
    const { scores } = await runRouteEval({ cases, client })
    // Every fixture case that names no data area, person or date stays on chat: well above 5%.
    expect(scores.falseChatRate).toBeGreaterThan(0.05)
    expect(thresholdBreaches(scores, { falseChatRate: 0.05 })).toHaveLength(1)
  })
})
