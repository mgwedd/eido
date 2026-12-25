import { describe, expect, it } from "vitest"
import { searchWords, viewHolds, wordsHeld } from "./find"
import { viewItem } from "./view"
import type { AccessItem } from "./view"

const item: AccessItem = {
  id: "one",
  names: ["Catherine Vale"],
  who: "Catherine Vale <c.vale@example.org>",
  about: "The shed roof",
  text: "Room 12 costs $420. Call 555-0142.",
  sensitive: false,
  length: 34,
}
const viewed = (see: number, hide: Parameters<typeof viewItem>[1]["hide"]) => {
  const view = viewItem(item, { see, hide }, { terms: {}, flags: [] })
  if (view === undefined || view === "count") throw new Error("no view")
  return view
}

describe("searchWords", () => {
  it.each([
    ["find my latest emails about the shed roof", ["shed", "roof"]],
    ["Müller's shed, the SHED", ["muller", "s", "shed"]],
    ["show me the latest emails", []],
    ["a1 b1 c1 d1 e1 f1 g1 h1 i1", "a1 b1 c1 d1 e1 f1 g1 h1".split(" ")],
    [undefined, []],
  ])("%s", (about, words) => {
    expect(searchWords(about)).toEqual(words)
  })
})

describe("wordsHeld", () => {
  it.each([
    ["the word", "The shed is blue", ["shed"], 1],
    ["a word one letter off", "The sheds are blue", ["shed"], 1],
    ["both words", "The shed is blue", ["shed", "blue"], 2],
    ["a name that sounds alike, in a text", "From Cathryn", ["cathrin"], 1],
    ["a word that only sounds alike", "The shad swims", ["shoot"], 0],
    ["nothing of it", "The shed is blue", ["train"], 0],
    ["a short word one letter off", "The bed is dug", ["red"], 0],
    ["a number close to another", "Room 12", ["11"], 0],
  ])("%s", (_, text, words, held) => {
    expect(wordsHeld(words, { text })).toBe(held)
  })

  it("matches a name by its sound", () => {
    const names = "Catherine Vale"
    expect(wordsHeld(["cathryn", "vail"], { text: "", names })).toBe(2)
    expect(wordsHeld(["vail"], { text: names })).toBe(0)
  })
})

describe("viewHolds", () => {
  it("counts the words in what the reader is given", () => {
    expect(viewHolds(viewed(100, []), ["vail", "roof", "420", "0142"])).toBe(4)
  })

  it("invariant: a word that is hidden, or beyond the amount, is not found", () => {
    expect(viewHolds(viewed(100, ["people"]), ["vail", "catherine"])).toBe(0)
    expect(viewHolds(viewed(100, ["contact"]), ["0142"])).toBe(0)
    expect(viewHolds(viewed(100, ["amounts"]), ["420"])).toBe(0)
    expect(viewHolds(viewed(40, []), ["420", "roof"])).toBe(1)
    expect(viewHolds(viewed(20, []), ["roof"])).toBe(0)
  })

  it("does not find the word that stands for something hidden", () => {
    expect(viewHolds(viewed(100, ["people", "contact"]), ["hidden"])).toBe(0)
  })
})
