import { describe, expect, it } from "vitest"
import type { GateAccessGroup } from "../generated/types"
import { ACCESS_AREAS, dialLevel } from "./model"
import { ruleSentence, sentenceText } from "./words"

const group = (
  id: string,
  kind: GateAccessGroup["kind"],
  name: string
): GateAccessGroup => ({ id, kind, name, match: [], about: "", areas: [] })
const groups = [
  group("garden", "topic", "Garden"),
  group("known", "sender", "Any business I’ve written to"),
  group("greenhouse", "company", "Greenhouse Supply"),
]
const say = (
  thing: string,
  rest: Partial<Parameters<typeof ruleSentence>[0]> = {}
) =>
  sentenceText(
    ruleSentence(
      { party: "claude", thing, see: 45, hide: ["numbers"], act: 1, ...rest },
      groups
    )
  )

describe("ruleSentence", () => {
  it.each([
    [
      "area:email",
      {},
      "Claude gets a short summary of email about any topic from anyone, with account and other numbers hidden, and asks before every change.",
    ],
    [
      "group:email/garden+known",
      { see: 100, hide: [], act: 2 as const },
      "Claude gets every word of email that looks to be about Garden from any business I’ve written to, with nothing else hidden, and asks only when a change matters.",
    ],
    [
      "group:greenhouse",
      { see: 0, hide: [], act: 0 as const },
      "Claude gets nothing from anything about any topic from Greenhouse Supply, and may change nothing.",
    ],
    [
      "area:money",
      { hide: ["numbers", "contact", "amounts"] as const },
      "Claude gets a short summary of money about any topic from anyone, with account and other numbers, contact details and amounts hidden.",
    ],
    [
      "item:docs:a:b",
      { see: 100 },
      "Claude gets every word of documents, for this one item only, with account and other numbers hidden.",
    ],
    [
      "area:texts",
      { party: "eido" },
      "Eido works on texts about any topic from anyone, and asks before every change.",
    ],
  ])("says %s", (thing, rest, sentence) => {
    expect(say(thing, rest)).toBe(sentence)
  })

  it("marks a blank left empty, because clearing one widens the rule", () => {
    const empty = (thing: string) =>
      ruleSentence(
        { party: "claude", thing, see: 45, hide: ["numbers"], act: 1 },
        groups
      ).flatMap((part) =>
        "blank" in part && part.empty === true ? [part.blank] : []
      )
    expect(empty("area:email")).toEqual(["topic", "who"])
    expect(empty("group:garden+known")).toEqual(["area"])
  })

  it("says each of the dial's defaults the same way as a rule someone drew", () => {
    const level = dialLevel({ edition: 1, dial: 3 }, "todos", "claude")
    expect(say("area:todos", { ...level, hide: [...level.hide] })).toBe(
      "Claude gets every word of to-dos about any topic from anyone, with account and other numbers and sensitive subjects hidden, and asks only when a change matters."
    )
    for (const area of ACCESS_AREAS)
      expect(
        say(`area:${area}`, {
          ...dialLevel({ edition: 1, dial: 4 }, area, "claude"),
        })
      ).toMatch(/^Claude gets .+\.$/)
  })
})
