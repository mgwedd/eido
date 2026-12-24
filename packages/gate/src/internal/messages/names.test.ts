import { describe, expect, test } from "vitest"
import { nameByHandle, showableName } from "./names"

describe("showableName", () => {
  test.each([
    ["a plain name", "Ada Example", true],
    ["accents and an apostrophe", "Zoë O’Example", true],
    ["a name with a short number", "Ada (flat 12)", true],
    ["an emoji", "Ada 🌵", true],
    ["100 characters", "a".repeat(100), true],
    ["101 characters", "a".repeat(101), false],
    ["only spaces", "   ", false],
    ["an address", "ada@example.org", false],
    ["a phone number", "+1 (555) 555-0123", false],
    ["a phone number in other digits", "٠١٢٣٤٥٦٧", false],
    ["a line break", "Ada\nExample", false],
    ["a right-to-left override", "Ada \u202eelpmaxE", false],
    ["a zero-width space", "Ada\u200bExample", false],
    ["a fullwidth address", "ada\uff20example.org", false],
    ["a combining mark on its letter", "Zoe\u0308 Example", true],
    ["a year", "Ada Example 1990", true],
    ["fullwidth digits", "\uff15\uff15\uff15\uff15\uff10\uff11\uff10", false],
    ["circled digits", "⑤⑤⑤⑤⓪①⓪", false],
    ["dingbat digits", "❺❺❺❺❶❶❶", false],
    ["digits between dots", "5·5·5·5·0·1·0", false],
    ["digits three signs apart", "555 / 555 / 0101", false],
    ["digits many spaces apart", "555     555     0101", false],
    ["digits with letters between", "Flat 12b, floor 345, 67", true],
    ["six digits", "Ada 55-50-10", true],
    ["a combining grapheme joiner", "Ada\u034f Example", false],
    ["a Hangul filler", "\u3164", false],
    ["a halfwidth Hangul filler", "Ada\uffa0", false],
    ["a blank braille pattern", "Ada \u2800Example", false],
    ["only a blank braille pattern", "\u2800", false],
    ["only a mark with no letter", "\u0301", false],
    ["only wide spaces", "\u3000\u00a0", false],
    ["a ligature that is over 100 characters long", "\ufdfa".repeat(6), false],
  ])("%s", (_what, name, shown) => {
    expect(showableName(name)).toBe(shown)
  })
})

describe("nameByHandle", () => {
  test("names a handle only when every answer agrees", () => {
    expect(
      nameByHandle(
        ["+15555550101", "+15555550102", "+15555550103"],
        [
          { handle: "+15555550101", name: "Ada Example" },
          { handle: "+15555550101", name: "Ada Example" },
          { handle: "+15555550102", name: "Ben Example" },
          { handle: "+15555550102", name: "Cleo Example" },
          { handle: "+15555550103", name: "call +15555550199" },
          { handle: "+15555550104", name: "Not Asked" },
        ]
      )
    ).toEqual(new Map([["+15555550101", "Ada Example"]]))
  })
})
