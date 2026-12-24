import { describe, expect, it } from "vitest"
import type { GateAccessGroup, GateAccessRules } from "../generated/types"
import { decide } from "./decide"
import { groupsOf, matchEntry } from "./groups"

const group = (
  id: string,
  match: string[],
  rest: Partial<GateAccessGroup> = {}
): GateAccessGroup => ({
  id,
  kind: "person",
  name: id,
  match,
  about: "",
  areas: [],
  ...rest,
})
const rules = (...groups: GateAccessGroup[]): GateAccessRules => ({
  edition: 1,
  dial: 0,
  groups,
  lines: [],
})
const ids = (match: string, people: Parameters<typeof groupsOf>[1]) =>
  groupsOf([rules(group("one", [match]))], people).map(({ id }) => id)
const mail = (...addresses: string[]) => ({ addresses })
const text = (...handles: string[]) => ({ addresses: [], handles })

describe("groupsOf", () => {
  it.each([
    ["the address itself", "ada@example.com", "ada@example.com"],
    ["letter case", "ada@example.com", "Ada@Example.COM"],
    ["fullwidth letters", "ada@example.com", "ａｄａ@example.com"],
    ["a display name", "ada@example.com", "Ada <ada@example.com>"],
    ["a domain", "example.com", "ada@example.com"],
    ["a domain's subdomain", "example.com", "ada@mail.example.com"],
    ["a domain written with an @", "@example.com", "ada@example.com"],
  ])("matches %s", (_, match, address) => {
    expect(ids(match, mail(address))).toEqual(["one"])
  })

  it.each([
    ["a tagged address", "ada@example.com", "ada+shop@example.com"],
    ["a domain that only ends alike", "example.com", "ada@notexample.com"],
    ["a parent domain", "mail.example.com", "ada@example.com"],
    [
      "an address in the display name",
      "ada@example.com",
      '"ada@example.com" <eve@example.org>',
    ],
    [
      "an address before the real domain",
      "example.com",
      "ada@example.com@example.org",
    ],
    ["a domain in the name part", "example.com", "x.example.com@example.org"],
    ["text that is no address", "example.com", "example.com"],
  ])("does not match %s", (_, match, address) => {
    expect(ids(match, mail(address))).toEqual([])
  })

  it.each([
    ["punctuation", "+1 (555) 010-0123", "+15550100123"],
    ["a number with no country code", "555-010-0123", "+15550100123"],
    ["the code without its plus", "15550100123", "+1 555 010 0123"],
    ["00 for the plus", "0044 20 7946 0958", "+442079460958"],
    ["a short code", "55501", "55501"],
    ["an address used for texts", "ada@example.com", "ada@example.com"],
  ])("matches a number whatever its %s", (_, match, handle) => {
    expect(ids(match, text(handle))).toEqual(["one"])
  })

  it.each([
    [
      "another country's number that ends alike",
      "555 010 0123",
      "+445550100123",
    ],
    ["a longer number", "+15550100123", "+155501001234"],
    ["a part of a number", "55501", "+15550155501"],
  ])("does not match %s", (_, match, handle) => {
    expect(ids(match, text(handle))).toEqual([])
  })

  it("takes a number from a text only, never from an address field", () => {
    expect(ids("+15550100123", mail("+15550100123"))).toEqual([])
  })

  it("sees through an invisible character in an address", () => {
    expect(ids("ada@example.com", mail("ad\u200Ba@example.com"))).toEqual([
      "one",
    ])
  })

  it("invariant: a layer nobody signed cannot put more people in a group", () => {
    const layers = [
      rules(group("one", ["ada@example.com"])),
      rules(group("one", ["example.com"])),
    ]
    expect(groupsOf(layers, mail("bea@example.com"))).toEqual([])
    expect(groupsOf(layers, mail("ada@example.com"))).toHaveLength(1)
  })

  it("finds a group in any layer once", () => {
    const one = group("one", ["example.com"])
    expect(groupsOf([rules(one), rules(one)], mail("ada@example.com"))).toEqual(
      [{ id: "one", sure: 100 }]
    )
  })
})

describe("invariant: a topic nobody judged can only take away", () => {
  const garden = group("garden", [], { kind: "topic", areas: ["email"] })
  const greenhouse = group("greenhouse", ["example.com"])

  it("takes the model's answer for a topic", () => {
    expect(
      groupsOf([rules(garden)], mail(), {
        topics: [{ group: "garden", sure: 91 }],
        unjudged: [],
      })
    ).toEqual([{ id: "garden", sure: 91 }])
  })

  it.each([
    ["was not asked about", undefined],
    ["is missing from the answer", { topics: [], unjudged: [] }],
    [
      "could not be judged",
      { topics: [{ group: "garden", sure: 100 }], unjudged: ["garden"] },
    ],
  ])("counts one that %s as between closing and opening", (_, topics) => {
    const [found] = groupsOf([rules(garden)], mail(), topics)
    expect(found?.sure).toBeGreaterThanOrEqual(40)
    expect(found?.sure).toBeLessThan(70)
  })

  it("does not let the model say that a person is on an item", () => {
    expect(
      groupsOf([rules(greenhouse)], mail("eve@example.org"), {
        topics: [{ group: "greenhouse", sure: 100 }],
        unjudged: [],
      })
    ).toEqual([])
  })
})

describe("a kind of sender", () => {
  const written = group("known", ["written"], { kind: "sender" })
  const place = (facts: Parameters<typeof groupsOf>[1]) =>
    groupsOf([rules(written)], facts)

  it("is a fact eido holds, whatever the address is", () => {
    expect(place({ senderKinds: ["written"] })).toEqual([
      { id: "known", sure: 100 },
    ])
    expect(
      place({ addresses: ["written@example.com"], senderKinds: ["new"] })
    ).toEqual([])
  })

  it("invariant: opens nothing when eido cannot tell", () => {
    const open: GateAccessRules = {
      ...rules(written),
      lines: [{ party: "claude", thing: "group:known", see: 100, hide: [] }],
    }
    const seen = (facts: Parameters<typeof groupsOf>[1]) =>
      decide(
        [open],
        { area: "email", groups: groupsOf([open], facts) },
        "claude"
      ).see
    expect(seen({ senderKinds: ["written"] })).toBe(100)
    expect(seen({})).toBe(0)
  })
})

describe("matchEntry", () => {
  it.each(["ada at example", "localhost", "@", "ada@", "12", "a b@c"])(
    "finds nothing that %s could match",
    (entry) => {
      expect(matchEntry(entry)).toBeUndefined()
    }
  )
})
