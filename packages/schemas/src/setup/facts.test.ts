import { describe, expect, test } from "vitest"

import { wordsOf } from "./engine"
import { CHECK_SOURCE, fact, sourceOf } from "./facts"
import { FEATURES } from "./features/index"
import type { SetupFeature } from "./model"

const features: readonly SetupFeature[] = FEATURES
const checks = features.flatMap((feature) => feature.checks)

describe("CHECK_SOURCE", () => {
  test("names who answers every declared check, and no other", () => {
    expect(Object.keys(CHECK_SOURCE).sort()).toEqual(
      checks.map(({ id }) => id).sort()
    )
  })

  test("a name nobody declared has no source, an inherited one neither", () => {
    expect(sourceOf("gmail.sync")).toBe("core")
    expect(sourceOf("made.up")).toBeUndefined()
    expect(sourceOf("constructor")).toBeUndefined()
  })
})

describe("wordsOf", () => {
  test("has words for every answer, with the detail in place", () => {
    for (const { id, codes } of checks)
      for (const code of Object.keys(codes)) {
        const words = wordsOf(features, { check: id, code, detail: "7" })
        expect([id, code, words?.says.includes("{detail}")]).toEqual([
          id,
          code,
          false,
        ])
      }
    expect(
      wordsOf(features, fact("messages.conversations", "some", "7"))?.says
    ).toBe("eido reads 7 of your conversations.")
  })

  test("has none for a check or an answer it does not know", () => {
    expect(wordsOf(features, { check: "made.up", code: "ok" })).toBeUndefined()
    expect(
      wordsOf(features, { check: "gmail.sync", code: "constructor" })
    ).toBeUndefined()
  })
})
