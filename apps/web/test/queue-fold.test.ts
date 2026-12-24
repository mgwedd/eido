import { describe, expect, test } from "vitest"
import { fileSize, foldList, foldText } from "../lib/queue/fold"

const lines = (n: number) =>
  Array.from({ length: n }, (_, i) => `line ${String(i + 1)}`).join("\n")

describe("foldText", () => {
  test("a text a little over eight lines is shown whole", () => {
    expect(foldText(lines(10))).toBeNull()
  })

  test("a longer one keeps its first eight lines and counts the rest", () => {
    expect(foldText(lines(11))).toEqual({
      head: lines(8),
      rest: "3 more lines",
    })
  })

  test("one long line is cut between words and counted in characters", () => {
    const text = "word ".repeat(300).trim()
    const fold = foldText(text)
    expect(fold?.head).toBe("word ".repeat(120).trim())
    expect(fold?.rest).toBe("900 more characters")
  })

  test("a word longer than the fold is cut, never through a character", () => {
    const fold = foldText(`x${"\u{1F600}".repeat(500)}`)
    expect(fold?.head).toBe(`x${"\u{1F600}".repeat(299)}`)
    expect(fold?.rest).toBe("402 more characters")
  })

  test.each([
    lines(40),
    `${"long ".repeat(200)}\n${lines(5)}`,
    `\n\n${lines(30)}\n\n`,
  ])("nothing between the head and the rest is lost", (text) => {
    const fold = foldText(text)
    expect(fold).not.toBeNull()
    expect(text.startsWith(fold?.head ?? "no head")).toBe(true)
  })

  test("a cut line counts as one of the lines that are left", () => {
    expect(foldText(`${"long ".repeat(200)}\nlast`)?.rest).toBe("2 more lines")
  })
})

test("a list of five is whole; from six it keeps five and counts the rest", () => {
  expect(foldList(["a", "b", "c", "d", "e"])).toBeNull()
  expect(foldList(["a", "b", "c", "d", "e", "f", "g"])).toEqual({
    head: ["a", "b", "c", "d", "e"],
    rest: "2 more",
  })
})

test.each([
  [0, "0 bytes"],
  [999, "999 bytes"],
  [1000, "1.0 KB"],
  [48_200, "48 KB"],
  [2_449_000, "2.4 MB"],
  [3_000_000_000_000, "3000 GB"],
])("%i bytes read %s", (bytes, text) => {
  expect(fileSize(bytes)).toBe(text)
})
