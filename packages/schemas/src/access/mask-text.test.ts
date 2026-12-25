import { describe, expect, it } from "vitest"
import {
  foldKeepingPlace,
  foldText,
  latinLetters,
  plainLetters,
  withoutEnd,
} from "./mask-text"

describe("foldKeepingPlace", () => {
  // Fullwidth letters fold to plain ones, a mark joins its letter, and a soft hyphen is dropped.
  const raw = "\uFF21e\u0301\u00ADx"
  const folded = foldKeepingPlace(raw)

  it("finds each stretch in the other text", () => {
    expect(folded.text).toBe("A\u00E9x")
    // The mark alone still stands for the whole letter, both ways.
    expect(folded.fold({ start: 2, end: 3 })).toEqual({ start: 1, end: 2 })
    // What was dropped goes with the character before it.
    expect(folded.unfold({ start: 1, end: 2 })).toEqual({ start: 1, end: 4 })
    expect(folded.unfold({ start: 0, end: 3 })).toEqual({ start: 0, end: 5 })
  })

  it("keeps an empty stretch at the edge it stands at", () => {
    expect(folded.fold({ start: 0, end: 0 })).toEqual({ start: 0, end: 0 })
    expect(folded.unfold({ start: 0, end: 0 })).toEqual({ start: 0, end: 0 })
    expect(folded.fold({ start: 5, end: 5 })).toEqual({ start: 3, end: 3 })
    expect(folded.unfold({ start: 3, end: 3 })).toEqual({ start: 5, end: 5 })
  })

  it("leaves a text that folds to itself alone", () => {
    const { text, fold, unfold } = foldKeepingPlace("plain")
    expect(text).toBe("plain")
    for (const find of [fold, unfold])
      expect(find({ start: 1, end: 3 })).toEqual({ start: 1, end: 3 })
  })
})

describe("the letters and digits of a text", () => {
  it("folds the digits of other scripts, the last of one script too", () => {
    // Arabic, Devanagari, and Adlam, whose digits take two units each.
    expect(foldText("\u0660\u0669 \u0966\u096F \u{1E950}\u{1E959}")).toBe(
      "09 09 09"
    )
  })

  it("reads look-alike letters as Latin only in a word that mixes the two", () => {
    expect(latinLetters("p\u0430ssw\u043Erd \u0430\u043E")).toBe(
      "password \u0430\u043E"
    )
    expect(latinLetters("\u0420assword")).toBe("Password")
  })

  it("drops accents and keeps every place", () => {
    expect(plainLetters("Jos\u00E9 S\u00F8ren \u0141ucja \uAC00")).toBe(
      "Jose Soren Lucja \uAC00"
    )
  })
})

describe("withoutEnd", () => {
  it.each([
    ["orchard!?.", "orchard"],
    ["or.chard", "or.chard"],
    ["!orchard", "!orchard"],
    ["orchard! ", "orchard! "],
    ["?!.", ""],
    ["", ""],
  ])("takes the signs at the end of %j and no others", (text, left) => {
    expect(withoutEnd(text, ".!?")).toBe(left)
  })

  it("reads a long row of signs once, wherever it stands", () => {
    const row = "!".repeat(100_000)
    const from = performance.now()
    expect(withoutEnd(row, ".!?")).toBe("")
    expect(withoutEnd(`${row}a`, ".!?")).toBe(`${row}a`)
    // From each sign to the end of the row takes seconds.
    expect(performance.now() - from).toBeLessThan(500)
  })
})
