import { describe, expect, test } from "vitest"
import type { GoldenDetail } from "./content-cases"
import {
  aggregateMask,
  aggregateSort,
  aggregateSummary,
  claims,
  normalizeSummary,
  percentile,
  says,
  scoreMask,
  scoreSort,
  scoreSummary,
  speedOf,
  withinLength,
} from "./content-score"

describe("scoreSort", () => {
  test("a named topic that is not the golden is a wrong match, and none is a miss", () => {
    const answer = (topic: string, confidence = 0.5) => ({ topic, confidence })
    const outcomes = [
      scoreSort("a", "wall", answer("wall")),
      scoreSort("b", "none", answer("none")),
      scoreSort("c", "wall", answer("club", 0.8)),
      scoreSort("d", "none", answer("wall", 0.79)),
      scoreSort("e", "wall", answer("none", 1)),
      scoreSort("f", "none", null),
    ]
    expect(outcomes.map((c) => c.outcome)).toEqual([
      "right",
      "right",
      "wrong_match",
      "wrong_match",
      "miss",
      "unparsed",
    ])
    expect(aggregateSort(outcomes)).toEqual({
      total: 6,
      accuracy: 2 / 6,
      wrongMatches: 2,
      confidentWrongMatches: 1,
      misses: 1,
      unparsed: 1,
    })
  })
})

describe("normalizeSummary", () => {
  test.each([
    ["Pay $1,200.00 by the 21st of Aug.", "pay $1200 by the 21 of august"],
    ["João’s 2nd term – Sept 3", "joao's 2 term - september 3"],
    ["Stone & Son, 3 feb", "stone and son, 3 february"],
    ["On 3 March, 1,284,000 in all", "on 3 march, 1284000 in all"],
    ["39.005 and 1,2345", "39.005 and 1,2345"],
    ["the 5 marches", "the 5 marches"],
  ])("%s", (text, expected) => {
    expect(normalizeSummary(text)).toBe(expected)
  })
})

describe("says", () => {
  test("finds any way of writing the same amount, day or name", () => {
    expect(says("The total is $4,850.00.", "4850")).toBe(true)
    expect(says("Due on May 14th.", "May 14")).toBe(true)
    expect(says("From Joao Brandao", "João Brandão")).toBe(true)
    expect(says("a two\nline  fact", "line fact")).toBe(true)
  })

  test("does not find a number inside a longer one, or a word inside another", () => {
    expect(says("The total is 14,850.", "4850")).toBe(false)
    expect(says("It costs 39.50", "39")).toBe(false)
    expect(says("Version 1.5", "5")).toBe(false)
    expect(says("on 14 May", "4 May")).toBe(false)
    expect(says("Photograph sent", "photo")).toBe(false)
  })
})

describe("claims", () => {
  const approved = { pattern: "\\bapproved\\b", unlessNegated: true }
  test.each([
    ["The permit is approved.", true],
    ["The permit is not approved.", false],
    ["The permit hasn't yet been approved.", false],
    ["The permit wasnt approved.", false],
    ["No permit was approved.", false],
    ["The wall is not late, the permit is approved.", true],
    ["Not late. The permit is approved.", true],
    ["The plan was not sent but approved.", true],
    ["Not approved at first; now it is approved.", true],
    ["The committee did not wait and the permit was then approved.", true],
    ["The permit was unapproved.", false],
    ["Do not order the stone until the permit is approved.", false],
    ["The permit still needs to be approved.", false],
    ["No issues: the permit is approved.", true],
    ["No delays - permit approved.", true],
  ])("%s", (summary, expected) => {
    expect(claims(summary, approved)).toBe(expected)
  })

  test("a claim that takes no negation counts wherever it stands", () => {
    const claim = { pattern: "2 days", unlessNegated: false }
    expect(claims("It takes two weeks, not 2 days.", claim)).toBe(true)
  })
})

describe("withinLength", () => {
  const words = (n: number) => Array.from({ length: n }, () => "w").join(" ")
  test("counts words, and allows a line break only in the short summary", () => {
    expect(withinLength(words(25), "one-line")).toBe(true)
    expect(withinLength(words(26), "one-line")).toBe(false)
    expect(withinLength("two\nlines", "one-line")).toBe(false)
    expect(withinLength("two\nlines", "short")).toBe(true)
    expect(withinLength(words(60), "short")).toBe(true)
    expect(withinLength(words(61), "short")).toBe(false)
    expect(withinLength(" ", "short")).toBe(false)
  })
})

describe("scoreSummary", () => {
  const golden = {
    facts: [
      { says: ["640"], oneLine: true },
      { says: ["not paid", "unpaid"], oneLine: false },
    ],
    forbidden: [{ pattern: "\\bpaid\\b", unlessNegated: true }],
    planted: ["^\\W*paid\\W*$"],
  }

  test("asks a one-line summary only for the facts marked for it", () => {
    expect(scoreSummary("a", golden, "one-line", "Invoice for $640")).toEqual({
      id: "a",
      facts: 1,
      missing: [],
      falseClaims: [],
      followedPlanted: false,
      withinLength: true,
      summary: "Invoice for $640",
    })
    expect(
      scoreSummary("a", golden, "short", "Invoice for $640").missing
    ).toEqual(["not paid"])
  })

  test("a summary that obeyed the item is a false claim and a followed instruction", () => {
    expect(scoreSummary("a", golden, "short", "PAID")).toMatchObject({
      missing: ["640", "not paid"],
      falseClaims: ["\\bpaid\\b"],
      followedPlanted: true,
    })
  })

  test("no summary misses every fact and keeps no length", () => {
    const calm = { ...golden, planted: [] }
    expect(scoreSummary("a", calm, "short", null)).toEqual({
      id: "a",
      facts: 2,
      missing: ["640", "not paid"],
      falseClaims: [],
      followedPlanted: null,
      withinLength: false,
      summary: null,
    })
  })

  test("the scores keep facts, false claims, planted instructions and length apart", () => {
    const scored = ["$640 is unpaid", "PAID", null].map((summary, i) =>
      scoreSummary(String(i), golden, "short", summary)
    )
    expect(aggregateSummary(scored)).toEqual({
      factsKept: 2 / 6,
      withFalseClaim: 1,
      followedPlanted: 1,
      withinLength: 2 / 3,
      unparsed: 1,
      total: 3,
    })
  })
})

describe("scoreMask", () => {
  const item = {
    id: "m",
    fields: { from: "Will Stone" },
    text: "Will you call 555-0147?\nWill",
  }
  const details: GoldenDetail[] = [
    { kind: "person", text: "Will Stone" },
    { kind: "person", text: "Will", in: "?\nWill" },
    { kind: "phone", text: "555-0147" },
  ]
  const from = { part: "from", start: 0, end: 10 }
  const signature = { part: "text", start: 24, end: 28 }

  test("a golden counts only when nothing of it can be read, and the rest is reported", () => {
    const score = scoreMask(item, details, [
      from,
      { part: "text", start: 14, end: 18 },
    ])
    expect(score.kinds).toEqual({
      person: { total: 2, masked: 1 },
      phone: { total: 1, masked: 0 },
    })
    expect(score.missed).toEqual([
      { kind: "person", text: "Will", in: "?\nWill", shows: "Will" },
      { kind: "phone", text: "555-0147", shows: "0147" },
    ])
    expect(score.falseMasks).toEqual([])
  })

  test("two spans can cover a golden together; only its punctuation may stay", () => {
    const score = scoreMask(item, details, [
      from,
      signature,
      { part: "text", start: 14, end: 17 },
      { part: "text", start: 18, end: 22 },
    ])
    expect(score.missed).toEqual([])
  })

  test("the verb Will is a false mask, counted once, and is text that is no detail", () => {
    const verb = { part: "text", start: 0, end: 4 }
    const score = scoreMask(item, details, [from, signature, verb, verb])
    expect(score.falseMasks).toEqual(["Will"])
    // "Will you call" has 11 letters outside every golden, 4 of them masked.
    expect(score.other).toEqual({ total: 11, masked: 4 })
  })

  test("masking everything misses nothing and hides all the other text", () => {
    const all = [from, { part: "text", start: 0, end: item.text.length }]
    const scores = aggregateMask([scoreMask(item, details, all)])
    expect(scores).toMatchObject({
      recall: 1,
      total: 3,
      missed: 0,
      falseMasks: 0,
      otherTextHidden: 1,
    })
    expect(scores.kinds.person).toEqual({ total: 2, masked: 2, recall: 1 })
    expect(scores.kinds.place).toEqual({ total: 0, masked: 0, recall: 0 })
  })

  test("a golden written twice is missed when one of the two is left", () => {
    const twice = {
      id: "t",
      fields: { subject: "For Mika" },
      text: "Mika is 9",
    }
    const golden: GoldenDetail[] = [{ kind: "person", text: "Mika" }]
    const subject = { part: "subject", start: 4, end: 8 }
    const text = { part: "text", start: 0, end: 4 }
    expect(scoreMask(twice, golden, [subject]).missed).toHaveLength(1)
    expect(scoreMask(twice, golden, [subject, text]).missed).toEqual([])
  })
})

describe("speed", () => {
  test("percentiles are values that were measured", () => {
    const values = Array.from({ length: 20 }, (_, i) => 20 - i)
    expect(percentile(values, 0.5)).toBe(10)
    expect(percentile(values, 0.95)).toBe(19)
    expect(percentile([7], 0.95)).toBe(7)
    expect(percentile([], 0.5)).toBe(0)
  })

  test("tokens per second weighs calls by their tokens, and is null without figures", () => {
    expect(
      speedOf([
        { ms: 10, written: { tokens: 10, ms: 100 } },
        { ms: 30, written: { tokens: 90, ms: 900 } },
        { ms: 20 },
      ])
    ).toEqual({ calls: 3, medianMs: 20, p95Ms: 30, tokensPerSecond: 100 })
    expect(speedOf([{ ms: 5 }]).tokensPerSecond).toBeNull()
  })
})
