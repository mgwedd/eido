import { describe, expect, it } from "vitest"
import { recipientOf } from "./pending"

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

describe("recipientOf", () => {
  it("keeps a right-to-left name from moving the number after it", () => {
    expect(recipientOf("messages.send", text({ name: "דנה" }))).toEqual({
      subtitle: "\u2068דנה\u2069 (+15555550101)",
    })
  })

  it("shows the handle, after the name when the gate found one", () => {
    expect(recipientOf("messages.send", text({}))).toEqual({
      subtitle: "+15555550101",
    })
    expect(recipientOf("messages.send", text({ name: "Sam Rivera" }))).toEqual({
      subtitle: "\u2068Sam Rivera\u2069 (+15555550101)",
    })
  })

  it("says nothing rather than cut a handle that is too long for a list", () => {
    const to = `${"a".repeat(290)}@example.org`
    expect(recipientOf("messages.send", text({ to }))).toEqual({})
  })

  it("says nothing for another kind or a payload that does not check out", () => {
    expect(recipientOf("email.send", text({}))).toEqual({})
    expect(recipientOf("messages.send", "{")).toEqual({})
    expect(recipientOf("messages.send", text({ service: "RCS" }))).toEqual({})
  })
})
