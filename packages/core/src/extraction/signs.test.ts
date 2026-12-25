import { describe, expect, test } from "vitest"
import { findSigns } from "./signs"
import { asks, quiet } from "./signs.test-support"

const found = (text: string) =>
  findSigns(text).map(({ start, end, strong }) => [
    text.slice(start, end),
    strong,
  ])

describe("findSigns", () => {
  test.each(asks)("sees that this asks for something: %j", (text) => {
    expect(findSigns(text)).not.toEqual([])
  })

  test.each(quiet)("sees that this asks for nothing: %j", (text) => {
    expect(found(text)).toEqual([])
  })

  test("a sign covers its wording and the amount or day beside it, whichever side it is on", () => {
    expect(found("Rent:\n\n due \n\n $61.07")).toEqual([
      ["due \n\n $61.07", true],
    ])
    expect(found("By Friday, please reply.")).toEqual([
      ["By Friday, please reply", true],
      ["By Friday", false],
    ])
  })

  test("an amount or a day too far away, or none, does not count", () => {
    const filler = "and so on ".repeat(20)
    expect(findSigns(`The bill ${filler} $20`)).toEqual([])
    expect(findSigns("Books are due back. We expire old links.")).toEqual([])
    expect(findSigns("We pay attention to that.")).toEqual([])
  })

  test("words joined by a stripped table still count, and parts of words do not", () => {
    expect(found("Total$84.20Due dateDec 27")).toContainEqual([
      "Due date",
      true,
    ])
    expect(findSigns("undue nonrenewable 2renew auto_renew overpay")).toEqual(
      []
    )
  })

  test("nothing owed is not an ask", () => {
    for (const text of [
      "No payment is due.",
      "Nothing more is due, thank you.",
      "Amount due: $0.00",
      "There are no late fees.",
      "No action needed.",
    ])
      expect(findSigns(text)).toEqual([])
    expect(findSigns("Amount due: $0.84")).not.toEqual([])
    expect(findSigns("Amount due: 0.840,00 EUR")).not.toEqual([])
  })

  test.each([
    "pay ",
    "$1",
    "1/2/",
    "statement ",
    "by the ",
    "payment is now past ",
    "expire $1 1/1 by 1 may sale ",
  ])("takes time in proportion to a long text of %j", (unit) => {
    const time = (chars: number): number => {
      const text = unit.repeat(Math.ceil(chars / unit.length))
      const runs = Array.from({ length: 3 }, () => {
        const started = performance.now()
        findSigns(text)
        return performance.now() - started
      })
      return Math.min(...runs)
    }
    // Ten times the text takes ten times as long; a quadratic scan would take a hundred times.
    const short = Math.max(time(20_000), 1)
    expect(time(200_000)).toBeLessThan(50 * short)
  })
})
