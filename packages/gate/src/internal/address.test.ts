import { describe, expect, it } from "vitest"
import { containsAddress, normalizeText } from "./address"

describe("normalizeText", () => {
  it("folds fullwidth forms, drops invisible characters and decodes the @ and . entities", () => {
    expect(normalizeText("ａ＠ｂ．ｃ")).toBe("a@b.c")
    expect(normalizeText("a​@­b")).toBe("a@b")
    expect(normalizeText("a&#64;b&#x2E;c &commat; &#046;")).toBe("a@b.c @ .")
  })
})

describe("containsAddress", () => {
  it.each([
    ["a plain address", "avery.quinn@example.invalid"],
    ["an address with no dot in the host", "root@localhost"],
    ["a fullwidth at sign", "avery＠example．invalid"],
    ["a zero-width space inside", "avery​@example.invalid"],
    ["the decimal entity", "avery&#64;example.invalid"],
    ["the hex entity", "avery&#x40;example.invalid"],
    ["the named entity", "avery&commat;example.invalid"],
    ["spaces around the at", "avery @ example.invalid"],
    ["spaces around the at and the dot", "avery @ example . invalid"],
    ["letters spaced out before the at", "a v e r y @ x"],
    ["letters spaced out after the at", "avery @ e x a m p l e"],
    ["a bracketed at", "avery [at] example"],
    ["a parenthesised at", "avery(at)example.invalid"],
    ["a braced at in capitals", "avery {AT} example"],
    ["a spelled-out at and dot", "avery at example dot invalid"],
    ["a spelled-out at with a bracketed dot", "avery at example [dot] invalid"],
    ["a spelled-out at with a real dot", "write to avery at example.invalid"],
  ])("finds %s", (_, text) => {
    expect(containsAddress(text)).toBe(true)
  })

  it.each([
    ["a name", "Avery Quinn"],
    ["a subject with a spelled at", "Lunch at noon"],
    ["a time after at", "Meeting at 3.30pm"],
    ["a sentence break after at", "Dinner at Joe's. Bring wine"],
    ["a lone at sign used as at", "Drinks @ the bar"],
    ["a price after an at sign", "Tickets @ 4.99"],
  ])("passes %s", (_, text) => {
    expect(containsAddress(text)).toBe(false)
  })
})
