import { describe, expect, test } from "vitest"
import { shorten, wordDiff, type Piece } from "../lib/word-diff"

const same = (text: string): Piece => ({ text, changed: false })
const changed = (text: string): Piece => ({ text, changed: true })
const text = (pieces: readonly Piece[]) =>
  pieces.map((piece) => piece.text).join("")

describe("wordDiff", () => {
  test("marks the one word that differs, on both sides", () => {
    expect(
      wordDiff(
        "Slip 22 is fine at $412.80 a month.",
        "Slip 22 is fine at $912.80 a month."
      )
    ).toEqual({
      before: [
        same("Slip 22 is fine at "),
        changed("$412.80"),
        same(" a month."),
      ],
      after: [
        same("Slip 22 is fine at "),
        changed("$912.80"),
        same(" a month."),
      ],
    })
  })

  test.each([
    [
      "an added end",
      "Hi Sam",
      "Hi Sam now",
      [same("Hi Sam")],
      [same("Hi Sam"), changed(" now")],
    ],
    [
      "a removed start",
      "Dear Sam",
      "Sam",
      [changed("Dear "), same("Sam")],
      [same("Sam")],
    ],
    [
      "two apart",
      "a b c d e",
      "a x c y e",
      [same("a "), changed("b"), same(" c "), changed("d"), same(" e")],
      [same("a "), changed("x"), same(" c "), changed("y"), same(" e")],
    ],
    [
      "neighbours as one",
      "to Ann Lee today",
      "to Bob Roe today",
      [same("to "), changed("Ann Lee"), same(" today")],
      [same("to "), changed("Bob Roe"), same(" today")],
    ],
    [
      "nothing",
      "same text",
      "same text",
      [same("same text")],
      [same("same text")],
    ],
    ["all of it", "", "new", [], [changed("new")]],
    [
      "only a line break",
      "a b",
      "a\nb",
      [same("a"), changed(" "), same("b")],
      [same("a"), changed("\n"), same("b")],
    ],
  ])("marks %s", (_name, before, after, left, right) => {
    expect(wordDiff(before, after)).toEqual({ before: left, after: right })
  })

  test("finds a word moved past others", () => {
    const { before, after } = wordDiff(
      "one two three four",
      "two three four one"
    )
    expect(before.filter((piece) => piece.changed)).toEqual([changed("one ")])
    expect(after.filter((piece) => piece.changed)).toEqual([changed(" one")])
  })

  test("loses no character, and marks a huge difference whole instead of comparing it", () => {
    const long = (word: string) =>
      `start ${Array.from({ length: 2000 }, (_, i) => `${word}${String(i)}`).join(" ")} end`
    const [a, b] = [long("a"), long("b")]
    const { before, after } = wordDiff(a, b)
    expect([text(before), text(after)]).toEqual([a, b])
    expect(before.map((piece) => piece.changed)).toEqual([false, true, false])
    expect(before[0]?.text).toBe("start ")
  })
})

describe("shorten", () => {
  test("leaves a short text alone", () => {
    const all = [same("a "), changed("b")]
    expect(shorten(all, 10)).toEqual({ pieces: all, cut: false })
  })

  test("keeps the change and what is around it", () => {
    const filler = "x".repeat(1000)
    const { pieces, cut } = shorten(
      [
        same(filler),
        changed("HERE"),
        same(filler),
        changed("THERE"),
        same(filler),
      ],
      1500
    )
    expect(cut).toBe(true)
    expect(pieces.map((piece) => piece.text.length)).toEqual([
      163, 4, 323, 5, 163,
    ])
    expect(pieces[1]).toEqual(changed("HERE"))
  })

  test("cuts the end of a change that is longer than the limit", () => {
    expect(shorten([changed("y".repeat(50)), same("z")], 10)).toEqual({
      pieces: [changed(`${"y".repeat(10)}…`)],
      cut: true,
    })
  })
})
