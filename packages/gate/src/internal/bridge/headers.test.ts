import { describe, expect, it } from "vitest"
import { internalIdOf, senderOf } from "./headers"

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
