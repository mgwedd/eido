import { describe, expect, it } from "vitest"
import { internalIdOf, messageIdOf, senderOf } from "./headers"

const block = (...lines: string[]) =>
  Buffer.from(`${lines.join("\r\n")}\r\n\r\n`)

describe("internalIdOf", () => {
  it.each([
    [
      "the first of several",
      ["X-Pm-Internal-Id: a==", "X-Pm-Internal-Id: b"],
      "a==",
    ],
    ["one in other letters", ["x-pm-internal-id: a=="], "a=="],
    ["one on the next line", ["X-Pm-Internal-Id:", " a=="], "a=="],
    // Bridge never writes these, so they are the sender's.
    ["one with a space before the colon", ["X-Pm-Internal-Id : a"], undefined],
    [
      "one inside a folded line",
      ["Message-Id: <m>", " X-Pm-Internal-Id: a"],
      undefined,
    ],
    ["one of two words", ["X-Pm-Internal-Id: a", " b"], undefined],
    ["an empty one", ["X-Pm-Internal-Id: "], undefined],
  ])("reads %s", (_, lines, expected) => {
    expect(internalIdOf(block(...lines))).toBe(expected)
  })
})

describe("a line that only looks like the start of one", () => {
  it.each(["\r", "\u2028", "\u2029"])(
    "does not begin a header after %j",
    (end) => {
      expect(
        internalIdOf(
          block(`Message-ID: <a>${end}X-Pm-Internal-Id: forged`, "Subject: b")
        )
      ).toBeUndefined()
      expect(messageIdOf(block(`Subject: a${end}Message-ID: <b>`))).toBe(
        undefined
      )
    }
  )

  it("does not hide the header below it", () => {
    const headers = block(
      "Subject: a\u2028X-Pm-Internal-Id: forged",
      "X-Pm-Internal-Id: a==",
      "Message-ID:",
      " <b>"
    )
    expect(internalIdOf(headers)).toBe("a==")
    expect(messageIdOf(headers)).toBe("<b>")
  })
})

describe("senderOf", () => {
  it.each([
    ["nobody", undefined, ""],
    ["a group's name", [{ name: "a@b.example", address: "" }], ""],
    [
      "non-ASCII letters",
      [{ address: "JÜRGEN@Bücher.example" }],
      "jürgen@bücher.example",
    ],
  ])("answers for %s", (_, from, expected) => {
    expect(senderOf(from)).toBe(expected)
  })
})
