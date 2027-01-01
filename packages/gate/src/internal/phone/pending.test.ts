import { describe, expect, it } from "vitest"
import { namedIn } from "./pending"

const text = (args: Record<string, string>): string =>
  JSON.stringify({
    kind: "messages.send",
    args: {
      conversation: "any;-;+15555550101",
      to: "+15555550101",
      service: "iMessage",
      text: "Running late.",
      ...args,
    },
  })

const title = (args: Record<string, string>) =>
  namedIn("messages.send", text(args)).title

describe("the title of a waiting text", () => {
  it("is who it goes to: the handle, after the name when the gate found one", () => {
    expect(title({})).toBe("Text to +15555550101")
    expect(title({ name: "Sam Rivera" })).toBe(
      "Text to \u2068Sam Rivera\u2069 (+15555550101)"
    )
  })

  it("keeps a right-to-left name from moving the number after it", () => {
    expect(title({ name: "דנה" })).toBe(
      "Text to \u2068דנה\u2069 (+15555550101)"
    )
  })

  it("marks a handle that is too long for a list as cut", () => {
    const to = `${"a".repeat(290)}@example.org`
    expect(title({ to })).toBe(`Text to ${"a".repeat(200)}…`)
  })

  it("says nothing for a payload that does not check out", () => {
    expect(namedIn("messages.send", "{")).toEqual({})
    expect(title({ service: "RCS" })).toBeUndefined()
  })
})
