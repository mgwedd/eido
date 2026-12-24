import { describe, expect, it } from "vitest"
import type { GateAccessGroup, GateAccessRules } from "../generated/types"
import { decide } from "./decide"
import { groupsOf } from "./groups"

const group = (change: Partial<GateAccessGroup>): GateAccessGroup => ({
  id: "g",
  kind: "person",
  name: "Dana",
  match: ["dana@example.com"],
  about: "",
  areas: [],
  ...change,
})
const rules = (
  groups: GateAccessGroup[],
  lines: GateAccessRules["lines"] = []
): GateAccessRules => ({ dial: 0, groups, lines })
const none = { topics: [], unjudged: [] }

describe("groupsOf for people and companies", () => {
  it.each([
    ["the same address", ["dana@example.com"], "dana@example.com", true],
    [
      "another case and spacing",
      ["dana@example.com"],
      " Dana@Example.COM ",
      true,
    ],
    [
      "an invisible character",
      ["dana@example.com"],
      "da\u200Bna@example.com",
      true,
    ],
    ["someone else there", ["dana@example.com"], "sam@example.com", false],
    ["a longer address", ["dana@example.com"], "xdana@example.com", false],
    ["a domain", ["example.com"], "sam@example.com", true],
    ["a domain written with @", ["@example.com"], "sam@example.com", true],
    ["a subdomain", ["example.com"], "sam@mail.example.com", true],
    [
      "a domain that only ends alike",
      ["example.com"],
      "sam@notexample.com",
      false,
    ],
    [
      "a domain in the name part",
      ["example.com"],
      "example.com@example.org",
      false,
    ],
    [
      "a phone number written another way",
      ["+1 (555) 010-1234"],
      "+15550101234",
      true,
    ],
    [
      "a phone number without its country code",
      ["555-010-1234"],
      "+15550101234",
      true,
    ],
    ["the end of a phone number", ["0101234"], "+15550101234", false],
    [
      "a phone number against an address",
      ["5550101234"],
      "5550101234@example.com",
      false,
    ],
  ])("%s", (_, match, address, found) => {
    const layers = [rules([group({ match })])]
    expect(groupsOf(layers, ["other@example.net", address], none)).toEqual(
      found ? [{ id: "g", sure: 100 }] : []
    )
  })

  it("finds a group that only a later layer has", () => {
    expect(
      groupsOf([rules([]), rules([group({})])], ["dana@example.com"], none)
    ).toEqual([{ id: "g", sure: 100 }])
  })
})

describe("groupsOf for topics", () => {
  const boats = group({
    id: "boats",
    kind: "topic",
    name: "Boats",
    match: [],
    areas: ["email"],
  })
  const layers = (see: number): GateAccessRules[] => [
    rules(
      [boats],
      [
        { party: "claude", thing: "area:email", see: 50, hide: [] },
        { party: "claude", thing: "group:boats", see, hide: [] },
      ]
    ),
  ]
  const seen = (see: number, matches: Parameters<typeof groupsOf>[2]) =>
    decide(
      layers(see),
      { area: "email", groups: groupsOf(layers(see), [], matches) },
      "claude"
    ).see

  it("passes on how sure the model was", () => {
    expect(
      seen(100, { topics: [{ group: "boats", sure: 90 }], unjudged: [] })
    ).toBe(100)
    expect(
      seen(0, { topics: [{ group: "boats", sure: 5 }], unjudged: [] })
    ).toBe(50)
  })

  it.each([
    ["listed as unjudged", { topics: [], unjudged: ["boats"] }],
    ["not mentioned at all", none],
    [
      "both judged and unjudged",
      { topics: [{ group: "boats", sure: 95 }], unjudged: ["boats"] },
    ],
  ])("invariant: a topic %s can close and never open", (_, matches) => {
    expect(seen(100, matches)).toBe(50)
    expect(seen(0, matches)).toBe(0)
  })
})
