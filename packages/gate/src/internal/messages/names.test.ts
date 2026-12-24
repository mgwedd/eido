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
