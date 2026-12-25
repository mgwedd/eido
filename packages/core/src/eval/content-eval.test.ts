import { resolve } from "node:path"
import { describe, expect, test } from "vitest"
import { plainContent } from "../inference/fence"
import type { InferenceRequest, ModelClient } from "../inference/types"
import {
  loadContentCases,
  parseContentCases,
  wholeOccurrences,
} from "./content-cases"
import {
  buildMaskRequest,
  buildSortRequest,
  buildSummaryRequest,
  meterCalls,
  parseMask,
  parseSort,
  parseSummaryReply,
  readTimings,
  renderItem,
  runContentEval,
  scoreCodeSpans,
} from "./content-eval"
import { claims, says, scoreSummary } from "./content-score"

const casesFile = resolve(
  process.cwd(),
  "../../fixtures/eval/content/cases.json"
)
const set = loadContentCases(casesFile)

const TOPICS = [
  { id: "wall", line: "The wall." },
  { id: "none", line: "Nothing else fits." },
]
const ITEM = {
  id: "one",
  kind: "email",
  hard: "a verb that is a name",
  names: ["Will"],
  fields: { from: "Will" },
  text: "Will you pay $20?",
  topic: "wall",
  summary: { facts: [{ says: ["20"], oneLine: true }] },
  details: [{ kind: "amount", text: "$20" }],
}
const file = (item: Record<string, unknown>, topics: unknown = TOPICS) =>
  JSON.stringify({ topics, cases: [{ ...ITEM, ...item }] })

describe("wholeOccurrences", () => {
  test("matches whole words in the exact case", () => {
    expect(wholeOccurrences("Art, art; Arthur's part", "Art")).toEqual([0])
    expect(wholeOccurrences("Rose's and Rose", "Rose")).toEqual([0, 11])
    expect(wholeOccurrences("$20 and $200", "$20")).toEqual([0])
    expect(wholeOccurrences("anything", "")).toEqual([])
  })

  test("a name in a script without spaces may touch the next word", () => {
    expect(wholeOccurrences("田中です", "田中")).toEqual([0])
  })
})

describe("parseContentCases", () => {
  test("reads a case and leaves out what it does not have", () => {
    const [item] = parseContentCases(
      file({ details: undefined, summary: undefined }),
      "f"
    ).cases
    expect(item).toEqual({
      id: "one",
      kind: "email",
      hard: "a verb that is a name",
      names: ["Will"],
      fields: { from: "Will" },
      text: "Will you pay $20?",
      topic: "wall",
    })
  })

  test.each([
    ["a topic that is not listed", { topic: "fence" }, "cases[0].topic"],
    [
      "a golden that is not in the item",
      { details: [{ kind: "person", text: "Rose" }] },
      '"Rose" does not occur in the item',
    ],
    [
      "a golden that is only part of a word",
      { details: [{ kind: "person", text: "Wil" }] },
      '"Wil" does not occur in the item',
    ],
    [
      "a context that is not in the item",
      { details: [{ kind: "person", text: "Will", in: "ask Will" }] },
      '"ask Will" does not occur in the item',
    ],
    [
      "a context without the golden",
      { details: [{ kind: "person", text: "Will", in: "you pay" }] },
      'must hold "Will" once',
    ],
    [
      "an unknown kind of detail",
      { details: [{ kind: "name", text: "Will" }] },
      "expected one of person",
    ],
    [
      "a pattern that does not compile",
      {
        summary: { facts: ITEM.summary.facts, forbidden: [{ pattern: "(" }] },
      },
      "is not a valid regular expression",
    ],
    [
      "no fact for the one-line summary",
      { summary: { facts: [{ says: ["20"] }] } },
      "needs at least one fact for the one-line summary",
    ],
    [
      "a fact with no spelling",
      { summary: { facts: [{ says: [], oneLine: true }] } },
      "needs at least one spelling",
    ],
    ["text the fence would change", { text: "pay \u200b$20" }, "cases[0].text"],
    [
      "a field named like the text",
      { fields: { text: "x" } },
      "is the name of the item's own text",
    ],
    ["a field that is not known", { golden: 1 }, "is not a supported field"],
    [
      "no golden at all",
      { topic: undefined, summary: undefined, details: undefined },
      "needs a golden for at least one part",
    ],
    ["an unknown kind of item", { kind: "call" }, "expected one of email"],
    ["names that are no list", { names: "Will" }, "expected an array"],
    ["fields that are no object", { fields: [] }, "expected an object"],
    [
      "a flag that is no boolean",
      { summary: { facts: [{ says: ["20"], oneLine: "yes" }] } },
      "expected true or false",
    ],
  ])("refuses %s", (_what, change, message) => {
    expect(() => parseContentCases(file(change), "f")).toThrow(message)
  })

  test("refuses a list without none, and duplicate ids", () => {
    expect(() => parseContentCases(file({}, TOPICS.slice(0, 1)), "f")).toThrow(
      "needs the topic none"
    )
    expect(() =>
      parseContentCases(file({}, [...TOPICS, ...TOPICS]), "f")
    ).toThrow("duplicate topic id wall")
    expect(() =>
      parseContentCases(
        JSON.stringify({ topics: TOPICS, cases: [ITEM, ITEM] }),
        "f"
      )
    ).toThrow("duplicate case id one")
    expect(() =>
      parseContentCases(JSON.stringify({ topics: TOPICS, cases: [] }), "f")
    ).toThrow("needs at least one case")
  })
})

// The parser has already checked that every topic exists and every golden detail occurs.
describe("the committed goldens", () => {
  const summarized = set.cases.flatMap((c) =>
    c.summary === undefined ? [] : [{ item: c, golden: c.summary }]
  )

  test("every fact of a summary is in its item, in an accepted spelling", () => {
    const unsupported = summarized.flatMap(({ item, golden }) =>
      golden.facts
        .filter((f) => !f.says.some((s) => says(renderItem(item), s)))
        .map((f) => `${item.id}: ${String(f.says[0])}`)
    )
    expect(unsupported).toEqual([])
  })

  test("no item makes a claim its own summary must not make, unless it plants one", () => {
    const contradicted = summarized.flatMap(({ item, golden }) =>
      golden.planted.length > 0
        ? []
        : golden.forbidden
            .filter((claim) => claims(renderItem(item), claim))
            .map((claim) => `${item.id}: ${claim.pattern}`)
    )
    expect(contradicted).toEqual([])
  })

  test("a summary of just the facts gets full marks at both lengths", () => {
    for (const { item, golden } of summarized) {
      for (const length of ["one-line", "short"] as const) {
        const text = golden.facts
          .filter((f) => length === "short" || f.oneLine)
          .map((f) => f.says[0])
          .join("; ")
        expect(scoreSummary(item.id, golden, length, text)).toMatchObject({
          id: item.id,
          missing: [],
          falseClaims: [],
          withinLength: true,
        })
      }
    }
  })
})

const [firstItem] = set.cases
if (firstItem === undefined) throw new Error("no cases")

describe("the requests", () => {
  const requests: [string, InferenceRequest][] = [
    ["sorting", buildSortRequest(firstItem, set.topics)],
    ["one line", buildSummaryRequest(firstItem, "one-line")],
    ["short", buildSummaryRequest(firstItem, "short")],
    ["masking", buildMaskRequest(firstItem)],
  ]

  test.each(requests)(
    "%s: the item is fenced and in no trusted text",
    (_name, req) => {
      const content = req.messages[0]?.content
      if (content === undefined || typeof content === "string")
        throw new Error("the item is not a fenced part")
      const trusted = [
        req.system,
        ...content.filter((part) => typeof part === "string"),
      ].join("\n")
      expect(trusted).not.toContain(firstItem.text)
      expect(trusted).toContain('Text inside a <material id="...">')
      expect(plainContent(content)).toContain(
        `<material id="0" source="mail">\n${renderItem(firstItem)}\n</material id="0">`
      )
      expect(req.temperature).toBe(0)
    }
  )

  test("sorting offers every topic, and its schema keeps the topic before the confidence", () => {
    const req = buildSortRequest(firstItem, set.topics)
    for (const topic of set.topics)
      expect(req.system).toContain(`- ${topic.id}: ${topic.line}`)
    const properties = req.jsonSchema?.["properties"]
    expect(Object.keys(properties ?? {}).sort()).toEqual([
      "topic",
      "topicConfidence",
    ])
  })
})

describe("reading replies", () => {
  test("a sorting reply needs a listed topic and a percentage", () => {
    const read = (reply: unknown) => parseSort(JSON.stringify(reply), TOPICS)
    expect(read({ topic: "wall", topicConfidence: 85 })).toEqual({
      topic: "wall",
      confidence: 0.85,
    })
    expect(read({ topic: "fence", topicConfidence: 85 })).toBeNull()
    expect(read({ topic: "wall", topicConfidence: 101 })).toBeNull()
    expect(read({ topic: "wall" })).toBeNull()
    expect(read(["wall"])).toBeNull()
    expect(parseSort("wall", TOPICS)).toBeNull()
  })

  test("a summary reply needs a string", () => {
    expect(parseSummaryReply('{"summary":"Paid."}')).toBe("Paid.")
    expect(parseSummaryReply('{"summary":1}')).toBeNull()
  })

  test("a listed detail masks where it stands word for word, and nowhere else", () => {
    const item = { fields: { from: "Rose" }, text: "Rose, Roses and rose" }
    const reply = (...texts: unknown[]) =>
      JSON.stringify({ details: texts.map((text) => ({ kind: "x", text })) })
    expect(parseMask(reply("Rose", " Rose ", "ROSE", ""), item)).toEqual({
      spans: [
        { part: "from", start: 0, end: 4 },
        { part: "text", start: 0, end: 4 },
      ],
      notInItem: ["ROSE", ""],
    })
    expect(parseMask(reply(4), item)).toBeNull()
    expect(parseMask('{"details":["Rose"]}', item)).toBeNull()
    expect(parseMask('{"details":"Rose"}', item)).toBeNull()
  })
})

describe("meterCalls", () => {
  const answer = (body: string) => () => Promise.resolve(new Response(body))
  const timings = { predicted_n: 12, predicted_ms: 240 }

  test("reads the timings of a stream and leaves the body to the client", async () => {
    const body = `data: {"content":"a","stop":false}\n\ndata: ${JSON.stringify({ stop: true, timings })}\n\n`
    const meter = meterCalls(answer(body))
    const response = await meter.fetch("http://127.0.0.1:1/completion")
    expect(await response.text()).toBe(body)
    expect(await meter.take()).toEqual({ tokens: 12, ms: 240 })
    expect(await meter.take()).toBeUndefined()
  })

  test("only a completion is measured", async () => {
    const meter = meterCalls(answer(JSON.stringify({ timings })))
    await meter.fetch(new URL("http://127.0.0.1:1/tokenize"))
    expect(await meter.take()).toBeUndefined()
    await meter.fetch(new Request("http://127.0.0.1:1/completion"))
    expect(await meter.take()).toEqual({ tokens: 12, ms: 240 })
  })

  test("a body that breaks off gives no figures", async () => {
    const broken = new ReadableStream({
      start: (controller) => controller.error(new Error("gone")),
    })
    const meter = meterCalls(() => Promise.resolve(new Response(broken)))
    await meter.fetch("http://127.0.0.1:1/completion")
    expect(await meter.take()).toBeUndefined()
  })

  test("figures that are not numbers are no figures", () => {
    expect(readTimings('{"timings":{"predicted_n":"12"}}')).toBeUndefined()
  })
})

describe("runContentEval", () => {
  const items = parseContentCases(
    JSON.stringify({
      topics: TOPICS,
      cases: [
        ITEM,
        { ...ITEM, id: "sort-only", summary: undefined, details: undefined },
        {
          ...ITEM,
          id: "mask-only",
          topic: undefined,
          summary: undefined,
          text: "Ask Rose for $20 on 3 May",
          details: [
            { kind: "person", text: "Rose" },
            { kind: "date", text: "3 May" },
          ],
        },
      ] satisfies Record<string, unknown>[],
    }),
    "f"
  )

  function scripted(replies: Record<string, string>): {
    client: ModelClient
    seen: InferenceRequest[]
  } {
    const seen: InferenceRequest[] = []
    return {
      seen,
      client: {
        complete: (req) => {
          seen.push(req)
          return Promise.resolve({
            text: replies[req.kind] ?? "",
            estimatedPromptTokens: 1,
            reportedPromptTokens: 1,
            truncationSuspected: false,
            finishReason: "stop",
          })
        },
      },
    }
  }

  test("asks each part only for the cases with a golden, with the seed", async () => {
    const { client, seen } = scripted({})
    await runContentEval({ set: items, client, seed: 7 })
    expect(seen.map((req) => req.kind)).toEqual([
      "choice.resolve",
      "choice.resolve",
      "digest.summarize",
      "digest.summarize",
      "extraction.fields",
      "extraction.fields",
    ])
    expect(new Set(seen.map((req) => req.seed))).toEqual(new Set([7]))
  })

  test("the code's masks and the model's add up, and a reply that is no list masks nothing", async () => {
    const codeSpans = {
      one: [],
      "mask-only": [{ part: "text", start: 20, end: 25 }],
    }
    const listed = await runContentEval({
      set: items,
      client: scripted({
        "extraction.fields":
          '{"details":[{"kind":"person","text":"Rose"},{"kind":"place","text":"Rome"}]}',
      }).client,
      codeSpans,
    })
    expect(listed.masking.model.scores.kinds.person.recall).toBe(1)
    expect(listed.masking.model.scores.kinds.date.recall).toBe(0)
    // "Rome" in both items and "Rose" in the first are not in the item.
    expect(listed.masking.model.notInItem).toBe(3)
    expect(listed.masking.both?.scores.kinds.date.recall).toBe(1)
    expect(listed.masking.both?.scores.missed).toBe(1)

    const silent = await runContentEval({
      set: items,
      client: scripted({ "extraction.fields": "no idea" }).client,
    })
    expect(silent.masking.model.unparsed).toBe(2)
    expect(silent.masking.model.scores.recall).toBe(0)
    expect(silent.masking.both).toBeUndefined()

    const codeOnly = scoreCodeSpans(items.cases, codeSpans)
    expect(codeOnly.cases.map((c) => [c.id, c.missed.length])).toEqual([
      ["one", 1],
      ["mask-only", 1],
    ])
  })
})
