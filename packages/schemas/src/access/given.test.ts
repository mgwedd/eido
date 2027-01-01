import { describe, expect, it } from "vitest"
import { givenAway, placesOfSigns, signsOf, withoutGiven } from "./given"
import { secretsOf } from "./mask-secrets"

const told = (text: string, others: string): string =>
  withoutGiven(others, givenAway(secretsOf([{ text }])))

describe("what one item gives away is hidden in the others", () => {
  it.each([
    ["Password: Maple7Lantern", "Maple7Lantern fails", "[hidden] fails"],
    ["Password: Maple7Lantern", "maple7 lantern fails", "[hidden] fails"],
    ["Password: Maple7 Lantern", "Maple7\nLantern fails", "[hidden] fails"],
    ["Password: Maple7 Lantern", "it is Maple7  Lantern.", "it is [hidden]."],
    [
      "Password: Maple7 Velvet Lantern",
      "(Maple7\nVelvet Lantern)",
      "([hidden])",
    ],
    ["The code is 77 31 90.", "77  31 90 fails", "[hidden] fails"],
    ["Your sign-in code is 773190.", "773 190 fails", "[hidden] fails"],
    [
      "The wifi password is Maple7Lantern",
      "İstanbul: Maple7lantern, maple7LANTERN",
      "İstanbul: [hidden], [hidden]",
    ],
    [
      "The password is correct horse battery",
      "correct horse battery?",
      "[hidden]?",
    ],
    [
      "Password: Maple7Lantern",
      "Ma\u200Bple7\u200BLantern fails",
      "[hidden] fails",
    ],
    [
      "The passphrase is quiet otter marble lantern",
      "quiet otter\u3164 marble lantern fails",
      "[hidden] fails",
    ],
    ["Password: 4Λόγος9Σ", "4ΛΌΓΟΣ9σ fails", "[hidden] fails"],
  ])("%j, then %j", (first, second, rest) => {
    expect(told(first, second)).toBe(rest)
  })

  it.each([
    ["The password is changed every month.", "It is changed every month."],
    ["The token is coming.", "The mast is coming."],
    ["Password: mast", "What does the mast cost?"],
    ["The door code is 4829.", "The mast costs 4829."],
    ["No secret here.", "The mast costs 900."],
  ])("%j leaves %j as it is", (first, second) => {
    expect(told(first, second)).toBe(second)
  })

  it("finds a long one, and thousands of short ones, without taking long", () => {
    const long = "a passphrase of quite a few words that goes on"
    const text = "blue heron ".repeat(10_000)
    const numbers = Array.from({ length: 10_000 }, (_, i) =>
      String(100_000 + i)
    )
    const before = performance.now()
    expect(
      placesOfSigns(`${text}${long}.`, [signsOf(long)]).map(
        ({ start, end }) => [start - text.length, end - text.length]
      )
    ).toEqual([[0, long.length]])
    expect(
      placesOfSigns(numbers.join(" "), numbers).length
    ).toBeGreaterThanOrEqual(10_000)
    expect(performance.now() - before).toBeLessThan(2_000)
  })

  it("takes out two that overlap as a whole", () => {
    const given = givenAway(
      secretsOf([
        { text: "Password: Maple7Lantern" },
        { text: "Password: Lantern8Harbor" },
      ])
    )
    expect(withoutGiven("x Maple7Lantern8Harbor y", given)).not.toMatch(
      /maple|lantern|harbor/iu
    )
  })
})
