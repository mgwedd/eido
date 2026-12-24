import type { GateAccessGroup, GateAccessRules } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { groupsOf, UNJUDGED_SURE } from "./groups"

const group = (extra: Partial<GateAccessGroup> = {}): GateAccessGroup => ({
  id: "g",
  kind: "company",
  name: "Harbor Yachts",
  match: ["example.com"],
  about: "",
  areas: ["email"],
  ...extra,
})
const layer = (...groups: GateAccessGroup[]): GateAccessRules => ({
  dial: 0,
  groups,
  lines: [],
})
const mail = (...addresses: string[]) => ({ addresses, handles: [] })
const inIt = (match: string, facts: Parameters<typeof groupsOf>[1]) =>
  groupsOf([layer(group({ match: [match] }))], facts).length === 1

describe("a person or a company", () => {
  it.each([
    ["the same address", "ada@example.com", mail("ada@example.com"), true],
    ["one in other letters", "ada@example.com", mail("Ada@EXAMPLE.com "), true],
    [
      "one with its name",
      "ada@example.com",
      mail("Ada <ada@example.com>"),
      true,
    ],
    [
      "one with an invisible character",
      "ada@example.com",
      mail("ad\u200Ba@example.com"),
      true,
    ],
    ["someone else there", "ada@example.com", mail("xada@example.com"), false],
    ["anyone at a domain", "example.com", mail("bea@example.com"), true],
    ["a domain written with @", "@example.com", mail("bea@example.com"), true],
    ["a subdomain", "example.com", mail("bea@mail.example.com"), true],
    [
      "a domain that ends alike",
      "example.com",
      mail("bea@notexample.com"),
      false,
    ],
    [
      "a domain that goes on",
      "example.com",
      mail("bea@example.com.example.net"),
      false,
    ],
    [
      "a domain as the name",
      "example.com",
      mail("example.com@example.net"),
      false,
    ],
    [
      "a number written another way",
      "+1 (555) 010-1234",
      { addresses: [], handles: ["5550101234"] },
      true,
    ],
    [
      "the end of a number",
      "0101234",
      { addresses: [], handles: ["+15550101234"] },
      false,
    ],
    [
      "a handle that is an address",
      "ada@example.com",
      { addresses: [], handles: ["ada@example.com"] },
      true,
    ],
  ] as const)("%s", (_, match, facts, found) => {
    expect(
      inIt(match, {
        addresses: [...facts.addresses],
        handles: [...facts.handles],
      })
    ).toBe(found)
  })

  it("is found by any one of several addresses, and by none when there are none", () => {
    expect(
      inIt("ada@example.com", mail("bea@example.org", "ada@example.com"))
    ).toBe(true)
    expect(groupsOf([layer(group())])).toEqual([])
  })

  it("invariant: a layer nobody signed cannot put more people in a group the signed one has", () => {
    const signed = layer(group({ match: ["ada@example.com"] }))
    const since = layer(group({ match: ["example.com"] }))
    expect(groupsOf([signed, since], mail("bea@example.com"))).toEqual([])
    expect(groupsOf([signed, since], mail("ada@example.com"))).toEqual([
      { id: "g", sure: 100 },
    ])
  })
})

describe("a topic", () => {
  const layers = [layer(group({ kind: "topic", match: [] }))]

  it("counts as sure as it was judged", () => {
    expect(
      groupsOf(layers, mail(), {
        topics: [{ group: "g", sure: 82 }],
        unjudged: [],
      })
    ).toEqual([{ id: "g", sure: 82 }])
  })

  it.each([
    ["nothing was said of it", { topics: [], unjudged: [] }],
    ["it could not be judged", { topics: [], unjudged: ["g"] }],
    [
      "it was judged and could not be",
      { topics: [{ group: "g", sure: 99 }], unjudged: ["g"] },
    ],
  ])("counts as enough to close and not to open when %s", (_, matches) => {
    expect(groupsOf(layers, mail(), matches)).toEqual([
      { id: "g", sure: UNJUDGED_SURE },
    ])
  })
})
