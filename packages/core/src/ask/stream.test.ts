import { describe, expect, test } from "vitest"
import { createProvisionalStream, provisionalText } from "./stream"

const FACTS = { matches: 1284, read: 6, searched: 9000 }

describe("provisionalText", () => {
  test("fills in the counts code computed, not the model's own", () => {
    expect(
      provisionalText("{matches} match; I read {read} of {searched}.", FACTS)
    ).toBe("1,284 match; I read 6 of 9,000.")
  })

  test("leaves citation tags out, with the space before them", () => {
    expect(provisionalText("Paid on 3 May [M1] and 9 May [M2].", FACTS)).toBe(
      "Paid on 3 May and 9 May."
    )
  })

  test("holds back a marker that is still being written", () => {
    expect(provisionalText("Paid [M", FACTS)).toBe("Paid")
    expect(provisionalText("Paid [M1", FACTS)).toBe("Paid")
    expect(provisionalText("Found {mat", FACTS)).toBe("Found")
    expect(provisionalText("Found {matches", FACTS)).toBe("Found")
  })

  test("releases an open bracket that is too long to be a tag", () => {
    const prose = "see [the long note that never closes"
    expect(provisionalText(prose, FACTS)).toBe(prose)
  })

  test("keeps brackets that are not citation tags", () => {
    expect(provisionalText("Subject [urgent] arrived.", FACTS)).toBe(
      "Subject [urgent] arrived."
    )
  })
})

describe("createProvisionalStream", () => {
  function collect(deltas: string[]): string[] {
    const heard: string[] = []
    const stream = createProvisionalStream(FACTS, (text) => heard.push(text))
    for (const delta of deltas) stream.push(delta)
    return heard
  }

  test("emits only what is new, and the pieces join to the provisional text", () => {
    const heard = collect([
      "Paid ",
      "[M",
      "1] on",
      " 3 May",
      ", {mat",
      "ches}.",
    ])
    expect(heard.join("")).toBe("Paid on 3 May, 1,284.")
    expect(heard).toEqual(["Paid", " on", " 3 May", ",", " 1,284."])
  })

  test("never sends a half-written tag or placeholder", () => {
    const heard = collect(["Hello [", "M12", "]", " {sear", "ched}"])
    for (const text of heard) {
      expect(text).not.toMatch(/[[\]{}]/)
    }
    expect(heard.join("")).toBe("Hello 9,000")
  })

  test("sends nothing for a piece that adds only whitespace or a tag", () => {
    expect(collect(["   ", "[M3]"])).toEqual([])
  })
})
