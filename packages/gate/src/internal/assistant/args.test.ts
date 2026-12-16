import { describe, expect, it } from "vitest"
import {
  ArgumentError,
  isRecord,
  oneOf,
  onlyKeys,
  optionalBoolean,
  optionalInteger,
  optionalText,
  optionalTextList,
  requiredText,
} from "./args"

describe("argument checks", () => {
  it("checks text by type, length and pattern", () => {
    const rule = { min: 2, max: 4 }
    expect(optionalText({}, "a", rule)).toBeUndefined()
    expect(requiredText({ a: "abc" }, "a", rule)).toBe("abc")
    expect(() => requiredText({}, "a", rule)).toThrow("a is required")
    expect(() => optionalText({ a: 3 }, "a", rule)).toThrow(
      "a must be a string"
    )
    expect(() => optionalText({ a: "x" }, "a", rule)).toThrow(
      "a must be 2 to 4 characters"
    )
    expect(() => optionalText({ a: "abcde" }, "a", { max: 4 })).toThrow(
      "a must be 0 to 4 characters"
    )
    expect(() =>
      optionalText({ a: "ab" }, "a", { max: 4, pattern: /^\d+$/ })
    ).toThrow("a must be well formed")
    expect(() =>
      optionalText({ a: "ab" }, "a", {
        max: 4,
        pattern: /^\d+$/,
        hint: "digits",
      })
    ).toThrow("a must be digits")
  })

  it("checks whole numbers in a range", () => {
    expect(optionalInteger({}, "n", 1, 5)).toBeUndefined()
    expect(optionalInteger({ n: 3 }, "n", 1, 5)).toBe(3)
    for (const n of ["3", 2.5, 0, 6])
      expect(() => optionalInteger({ n }, "n", 1, 5)).toThrow(ArgumentError)
  })

  it("checks a true or false value", () => {
    expect(optionalBoolean({}, "b")).toBeUndefined()
    expect(optionalBoolean({ b: false }, "b")).toBe(false)
    expect(optionalBoolean({ b: true }, "b")).toBe(true)
    expect(() => optionalBoolean({ b: "true" }, "b")).toThrow(
      "b must be true or false"
    )
  })

  it("checks a choice and falls back when it is absent", () => {
    expect(oneOf({}, "k", ["a", "b"], "a")).toBe("a")
    expect(oneOf({ k: "b" }, "k", ["a", "b"], "a")).toBe("b")
    expect(() => oneOf({ k: "c" }, "k", ["a", "b"], "a")).toThrow(
      "k must be one of a, b"
    )
  })

  it("checks a list of short strings", () => {
    expect(optionalTextList({}, "t", 2, 3)).toBeUndefined()
    expect(optionalTextList({ t: ["a", "bc"] }, "t", 2, 3)).toEqual(["a", "bc"])
    expect(() => optionalTextList({ t: "a" }, "t", 2, 3)).toThrow(
      "t must be a list of at most 2 strings"
    )
    expect(() => optionalTextList({ t: ["a", "b", "c"] }, "t", 2, 3)).toThrow(
      ArgumentError
    )
    expect(() => optionalTextList({ t: [""] }, "t", 2, 3)).toThrow(
      "each t entry must be 1 to 3 characters"
    )
    expect(() => optionalTextList({ t: ["abcd"] }, "t", 2, 3)).toThrow(
      ArgumentError
    )
  })

  it("refuses an argument the tool does not declare", () => {
    expect(() => onlyKeys({ a: 1 }, ["a"])).not.toThrow()
    expect(() => onlyKeys({ a: 1, b: 2 }, ["a"])).toThrow(
      "unexpected argument b"
    )
  })

  it("counts only plain objects as records", () => {
    expect(isRecord({})).toBe(true)
    expect(isRecord([])).toBe(false)
    expect(isRecord(null)).toBe(false)
    expect(isRecord("x")).toBe(false)
  })
})
