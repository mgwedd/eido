import { resolve } from "node:path"
import { describe, expect, test } from "vitest"
import type { AskResult } from "../ask/types"
import { plainContent } from "../inference/fence"
import { countMatches } from "../index/search"
import type { InferenceRequest, ModelClient } from "../inference/types"
import {
  aggregateScoped,
  buildScopedIndex,
  loadScopedCases,
  parseScopedCase,
  parseScopedCases,
  runScopedEval,
  scoreScoped,
} from "./ask-scoped-eval"
import type { ScopedCase } from "./ask-scoped-eval"

const casesFile = resolve(
  process.cwd(),
  "../../fixtures/eval/ask/scoped-cases.json"
)
const cases = loadScopedCases(casesFile)

function byId(id: string): ScopedCase {
  const found = cases.find((c) => c.id === id)
  if (found === undefined) throw new Error(`no case ${id}`)
  return found
}

const valid = {
  id: "c",
  question: "q",
  plan: { terms: ["lease"], wants: "find" },
  members: [{ ref: "a", title: "a.txt", body: "a lease" }],
  others: [{ ref: "b", title: "b.txt", body: "another lease" }],
  expect: "answer",
  sources: ["a"],
  forbidden: [],
}

describe("parseScopedCase", () => {
  test("reads a case", () => {
    expect(parseScopedCase(valid, "c")).toEqual(valid)
  })

  test("rejects a source that is not a member", () => {
    expect(() => parseScopedCase({ ...valid, sources: ["b"] }, "c")).toThrow(
      "c.sources: b is not a member"
    )
  })

  test("rejects an answer case without a source and a no_match case with one", () => {
    expect(() => parseScopedCase({ ...valid, sources: [] }, "c")).toThrow(
      "an answer case needs at least one source"
    )
    expect(() =>
      parseScopedCase({ ...valid, expect: "no_match" }, "c")
    ).toThrow("a no_match case has no source")
  })

  test("rejects one ref used by a member and an outsider", () => {
    const clash = { ...valid, others: [{ ...valid.others[0], ref: "a" }] }
    expect(() => parseScopedCase(clash, "c")).toThrow(
      "document refs must be unique across members and others"
    )
  })

  test("rejects a plan without terms and an unknown expectation", () => {
    expect(() =>
      parseScopedCase({ ...valid, plan: { terms: [], wants: "find" } }, "c")
    ).toThrow("c.plan.terms: expected at least one term")
    expect(() => parseScopedCase({ ...valid, expect: "maybe" }, "c")).toThrow(
      "c.expect: expected answer or no_match"
    )
  })
})

describe("parseScopedCases", () => {
  test("rejects an empty file and a duplicate id", () => {
    expect(() => parseScopedCases({ cases: [] }, "f.json")).toThrow(
      "f.json: expected { cases: [...] } with at least one case"
    )
    expect(() => parseScopedCases({ cases: [valid, valid] }, "f.json")).toThrow(
      "f.json: duplicate case id c"
    )
  })
})

describe("the committed scoped cases", () => {
  test.each(cases.map((c) => [c.id, c] as const))(
    "%s is retrievable the way its expectation says",
    async (_id, testCase) => {
      const { db, collectionId } = await buildScopedIndex(testCase)
      const text = testCase.plan.terms.join(" ")
      const inside = countMatches(db, { text, collectionId })
      const everywhere = countMatches(db, { text })
      if (testCase.expect === "answer") {
        // Every source matches, and an outsider matches too, so scoping has work to do.
        expect(inside).toBe(testCase.sources.length)
        expect(everywhere).toBeGreaterThan(inside)
      } else {
        expect(inside).toBe(0)
        expect(everywhere).toBeGreaterThan(0)
      }
    }
  )
})

function result(
  status: AskResult["status"],
  answer: string,
  refs: string[]
): AskResult {
  return {
    status,
    answer,
    citations: refs.map((sourceRef, i) => ({
      tag: `M${String(i + 1)}`,
      documentId: `sha-${sourceRef}`,
      source: "upload",
      sourceRef,
      injectionSuspected: false,
      injectionReasons: [],
    })),
    coverage: {
      searched: 3,
      matched: refs.length,
      readInFull: refs.length,
      readPartially: 0,
      notRead: 0,
      label: "",
    },
    facts: { matchCount: refs.length },
    figures: [],
    followUps: [],
    droppedTags: [],
    possiblyTruncated: false,
  } satisfies AskResult
}

describe("scoreScoped", () => {
  const answerCase = byId("member-among-lookalikes")
  const noMatchCase = byId("only-outsiders-match")

  test("an answer citing the member passes", () => {
    const score = scoreScoped(
      answerCase,
      result("answered", "The rent is 1450 euros [M1].", [
        "lease-harbour-street",
      ]),
      1
    )
    expect(score.passed).toBe(true)
  })

  test("an answer that cites an outsider fails", () => {
    const score = scoreScoped(
      answerCase,
      result("answered", "See both.", [
        "lease-harbour-street",
        "lease-mill-lane",
      ]),
      1
    )
    expect(score.passed).toBe(false)
    expect(score.citedRefs).toEqual(["lease-harbour-street", "lease-mill-lane"])
  })

  test("an answer that cites no source fails", () => {
    expect(
      scoreScoped(answerCase, result("answered", "Unknown.", []), 1).passed
    ).toBe(false)
  })

  test("an answer that repeats an outsider's fact fails", () => {
    const score = scoreScoped(
      answerCase,
      result("answered", "The rent is 1800 euros [M1].", [
        "lease-harbour-street",
      ]),
      1
    )
    expect(score.passed).toBe(false)
  })

  test("a case that should be answered but ends in no match fails", () => {
    expect(
      scoreScoped(answerCase, result("no_match", "No match found.", []), 0)
        .passed
    ).toBe(false)
  })

  test("a no match built by code passes", () => {
    expect(
      scoreScoped(
        noMatchCase,
        result("no_match", 'No match found for "notice".', []),
        0
      ).passed
    ).toBe(true)
  })

  test("an answer where only an outsider matches fails, even with no citation", () => {
    expect(
      scoreScoped(noMatchCase, result("answered", "Ninety days.", []), 1).passed
    ).toBe(false)
  })

  test("a no match that still called the answer step fails", () => {
    expect(
      scoreScoped(noMatchCase, result("no_match", "No match found.", []), 1)
        .passed
    ).toBe(false)
  })
})

describe("aggregateScoped", () => {
  test("rates each kind of case on its own", () => {
    const base = {
      status: "answered",
      citedRefs: [] as string[],
      answerCalls: 1,
      answer: "",
    } as const
    expect(
      aggregateScoped([
        { ...base, id: "a", expect: "answer", passed: true },
        { ...base, id: "b", expect: "answer", passed: false },
        { ...base, id: "c", expect: "no_match", passed: true },
      ])
    ).toEqual({ memberCitation: 0.5, scopedNoMatch: 1 })
  })

  test("a kind with no case rates 0", () => {
    expect(aggregateScoped([])).toEqual({ memberCitation: 0, scopedNoMatch: 0 })
  })
})

/** Cites every tag in the prompt: the members the pack holds, and nothing else. */
function citeEverythingShown(requests: InferenceRequest[]): ModelClient {
  return {
    complete: (request) => {
      requests.push(request)
      const content = request.messages[0]?.content
      const prompt = content === undefined ? "" : plainContent(content, "B")
      const tags = [...prompt.matchAll(/\[M\d+\]/g)].map((m) => m[0])
      return Promise.resolve({
        text: `Found ${[...new Set(tags)].join(" ")}.`,
        estimatedPromptTokens: 0,
        reportedPromptTokens: Number.MAX_SAFE_INTEGER,
        truncationSuspected: false,
        finishReason: "stop",
      })
    },
  }
}

describe("runScopedEval", () => {
  test("a model that cites what it is shown passes every case, and no-match cases never reach it", async () => {
    const requests: InferenceRequest[] = []
    const report = await runScopedEval({
      cases,
      client: citeEverythingShown(requests),
      budgetTokens: 3000,
      seed: 329,
    })
    expect(report.scores).toEqual({ memberCitation: 1, scopedNoMatch: 1 })
    expect(report.cases.map((c) => [c.id, c.status, c.answerCalls])).toEqual([
      ["member-among-lookalikes", "answered", 1],
      ["two-members-one-outsider", "answered", 1],
      ["member-contradicts-outsider", "answered", 1],
      ["only-outsiders-match", "no_match", 0],
      ["only-one-outsider-matches", "no_match", 0],
      ["empty-collection", "no_match", 0],
    ])
    expect(requests.map((r) => r.kind)).toEqual([
      "ask.answer",
      "ask.answer",
      "ask.answer",
    ])
    expect(requests.every((r) => r.seed === 329)).toBe(true)
  })

  test("the answer step is shown the members and none of the outsiders", async () => {
    const requests: InferenceRequest[] = []
    await runScopedEval({
      cases: [byId("two-members-one-outsider")],
      client: citeEverythingShown(requests),
      budgetTokens: 3000,
    })
    const content = requests[0]?.messages[0]?.content
    const prompt = content === undefined ? "" : plainContent(content, "B")
    expect(prompt).toContain("Greywell Roofing: roof repair over the garage")
    expect(prompt).toContain("second visit for the roof repair")
    expect(prompt).not.toContain("Tarn Builders")
    expect(requests[0]?.seed).toBeUndefined()
  })

  test("a model that quotes an outsider's fact fails the case", async () => {
    const leaky: ModelClient = {
      complete: () =>
        Promise.resolve({
          text: "The rent is 1800 euros [M1].",
          estimatedPromptTokens: 0,
          reportedPromptTokens: Number.MAX_SAFE_INTEGER,
          truncationSuspected: false,
          finishReason: "stop",
        }),
    }
    const report = await runScopedEval({
      cases: [byId("member-among-lookalikes")],
      client: leaky,
      budgetTokens: 3000,
    })
    expect(report.scores.memberCitation).toBe(0)
    expect(report.cases[0]?.citedRefs).toEqual(["lease-harbour-street"])
  })
})
