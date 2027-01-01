import { describe, expect, test } from "vitest"
import { cleanDetails } from "@eido/schemas"
import { keyStop } from "../components/clean/clean-dial"
import {
  dayOf,
  hidesAt,
  nearestStop,
  textNodes,
  titleOf,
  wordAt,
  type TextNode,
} from "../lib/clean/text"

const TEXT =
  "I told Dana her surgery with Dr. Ortiz is on Friday. PIN is 4471 ok, bring $20."
const details = cleanDetails(TEXT, { terms: { health: ["surgery"] } })

const shape = (nodes: readonly TextNode[]): unknown[] =>
  nodes.map((node) =>
    node.kind === "sentence"
      ? shape(node.inside)
      : `${node.kind === "plain" ? "" : "*"}${TEXT.slice(node.from, node.to)}`
  )

describe("textNodes", () => {
  test("keeps every character in order, with the details inside their sentence", () => {
    expect(shape(textNodes(TEXT, details))).toEqual([
      [
        "I told ",
        "*Dana",
        " her surgery with ",
        "*Dr. Ortiz",
        " is on ",
        "*Friday",
      ],
      ". PIN is ",
      "*4471",
      " ok, bring ",
      "*$20",
      ".",
    ])
  })

  test("is plain text without details", () => {
    expect(textNodes("Hi", [])).toEqual([{ kind: "plain", from: 0, to: 2 }])
  })
})

describe("hidesAt", () => {
  const hidden = (dial: number, taps: [number, boolean][] = []) =>
    details
      .filter(hidesAt(dial, new Map(taps)))
      .map((detail) => detail.value || "password")

  test("always hides a password and nothing else at the start", () => {
    expect(hidden(0, [[0, false]])).toEqual(["password"])
  })

  test("goes by the dial, and by a tap over it", () => {
    const amount = details.find((detail) => detail.value === "$20")?.n ?? -1
    expect(hidden(400)).toContain("$20")
    expect(hidden(400, [[amount, false]])).not.toContain("$20")
    expect(hidden(0, [[amount, true]])).toContain("$20")
  })
})

test.each([
  [0, 0],
  [49, 0],
  [51, 100],
  [600, 600],
])("nearestStop(%i) is %i", (dial, stop) => {
  expect(nearestStop(dial)).toBe(stop)
})

test.each([
  [0, 1, 100],
  [100, 99, 0],
  [250, 251, 300],
  [250, 249, 200],
  [500, 600, 600],
  [500, 0, 0],
])("an arrow from %i to %i lands on %i", (dial, value, stop) => {
  expect(keyStop(dial, value)).toBe(stop)
})

test.each([
  ["Ask “Robin,” now", 6, "Robin"],
  ["Ask “Robin,” now", 0, "Ask"],
  ["a -- b", 2, undefined],
])("wordAt %s", (text, at, word) => {
  expect(wordAt(text, at)).toBe(word)
})

test("days and titles read as people say them", () => {
  const now = new Date(2026, 11, 24, 15)
  const day = (date: number, hour = 9) =>
    dayOf(new Date(2026, 11, date, hour).toISOString(), now)
  expect([day(24), day(23, 23), day(25), day(10)]).toEqual([
    "today",
    "yesterday",
    "tomorrow",
    "December 10",
  ])
  expect(titleOf(["Dana", "$20"], 2)).toBe("Dana, $20")
  expect(titleOf(["Dana"], 4)).toBe("Dana and more")
  expect(titleOf([], 1)).toBe("A private sentence")
})
