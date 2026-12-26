import { describe, expect, it } from "vitest"
import type { GateAccessGroup, GateAccessRules } from "../generated/types"
import { decide } from "./decide"
import {
  TOPIC_UNJUDGED,
  foldPlace,
  groupsOf,
  lacksCountryCode,
  matchEntry,
} from "./groups"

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
    [
      "a domain in other letters, as mail servers write it",
      "b\u00fccher.example",
      "ada@mail.xn--bcher-kva.example",
    ],
    [
      "a domain as mail servers write it, in its own letters",
      "ada@xn--bcher-kva.example",
      "ada@B\u00dcCHER.example",
    ],
    ["a domain with letters none can have", "\u00fc.12", "ada@\u00fc.12"],
  ])("matches %s", (_, match, address) => {
    expect(ids(match, mail(address))).toEqual(["one"])
  })

  it.each([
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
    [
      "a domain in letters that only look alike",
      "example.com",
      "ada@ex\u0430mple.com",
    ],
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

  it("reads each entry of a group once, however many items it is matched with", () => {
    let reads = 0
    const match = new Proxy(
      ["ada@example.com", "example.org", "+15550100123"],
      {
        get(list, key, all): unknown {
          if (typeof key === "string" && /^\d+$/.test(key)) reads += 1
          return Reflect.get(list, key, all)
        },
      }
    )
    const of = rules(group("one", match))
    const found = ["ada@example.com", "eve@example.org", "eve@example.net"].map(
      (address) => groupsOf([of], mail(address)).length
    )
    expect(found).toEqual([1, 1, 0])
    expect(reads).toBe(3)
  })

  it("lets the line for a plain address only close for a tagged one", () => {
    const found = (address: string) =>
      groupsOf([rules(group("one", ["ada@example.com"]))], mail(address))
    expect(found("ada+shop@example.com")).toEqual([
      { id: "one", sure: TOPIC_UNJUDGED },
    ])
    expect(found("eve+ada@example.com")).toEqual([])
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

describe("invariant: someone on an item who did not send it only closes", () => {
  const garden = group("garden", [], { kind: "topic", areas: ["email"] })
  const about = { topics: [{ group: "garden", sure: 100 }], unjudged: [] }
  const see = (
    thing: string,
    level: number,
    area: number,
    facts: Parameters<typeof groupsOf>[1],
    match = "ada@example.com"
  ) => {
    const drawn: GateAccessRules = {
      ...rules(group("one", [match]), garden),
      lines: [
        { party: "claude", thing: "area:email", see: area, hide: [] },
        { party: "claude", thing, see: level, hide: [] },
      ],
    }
    return decide(
      [drawn],
      { area: "email", groups: groupsOf([drawn], facts, about) },
      "claude"
    ).see
  }
  const copied = {
    addresses: ["eve@example.org"],
    others: ["Ada <ada@example.com>"],
  }

  it.each([
    ["a person", "group:one", "ada@example.com"],
    ["a company", "group:one", "example.com"],
    ["a topic from a person", "group:garden+one", "ada@example.com"],
  ])("in a line about %s", (_, thing, match) => {
    const from = { addresses: ["ada@example.com"] }
    expect(see(thing, 100, 5, from, match)).toBe(100)
    expect(see(thing, 100, 5, copied, match)).toBe(5)
    expect(see(thing, 0, 45, copied, match)).toBe(0)
  })

  it("by phone number and by tagged address as well", () => {
    const by = (others: string[], match: string) =>
      groupsOf([rules(group("one", [match]))], { others })
    const closes = [{ id: "one", sure: TOPIC_UNJUDGED }]
    expect(by(["+15550100123"], "+1 555 010 0123")).toEqual(closes)
    expect(by(["ada+x@example.com"], "ada@example.com")).toEqual(closes)
    expect(by(["ada+x+y@example.com"], "ada@example.com")).toEqual(closes)
    expect(by(["eve@example.org"], "ada@example.com")).toEqual([])
  })

  it("unless they sent it too", () => {
    expect(
      see("group:one", 100, 5, {
        addresses: ["ada@example.com"],
        others: ["ada@example.com"],
      })
    ).toBe(100)
  })
})

describe("lacksCountryCode", () => {
  it.each([
    ["020 7946 0958", true],
    ["(555) 010-0123", true],
    ["15550100123", true],
    ["+44 20 7946 0958", false],
    ["0044 20 7946 0958", false],
    ["55501", false],
    ["ada@example.com", false],
  ])("%s", (entry, lacks) => {
    expect(lacksCountryCode(entry)).toBe(lacks)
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

describe("foldPlace", () => {
  it.each([
    ["dana@yard.example", "Dana Whitlock <Dana@Yard.example.>"],
    ["dana@yard.example", " ｄａｎａ@yard.example\n"],
    ["+12025550100", "(202) 555-0100"],
    ["+12025550100", "1 202 555 0100"],
    ["+31201234567", "0031 20 123 4567"],
    // Ten digits with their own country code are not a North American number.
    ["+3161234567", "+31 6 123 4567"],
    ["40404", "40404"],
    ["yard.example", "Yard.Example"],
  ])("gives %j for %j, and once more the same", (folded, text) => {
    expect(foldPlace(text)).toBe(folded)
    expect(foldPlace(folded)).toBe(folded)
  })

  it("keeps two people apart who only look alike", () => {
    const places = [
      "dana@yard.example",
      "dana+news@yard.example",
      "dana@mail.yard.example",
      "dana.whitlock@yard.example",
      "+12025550100",
      "+12025550101",
      "+202555010",
    ].map(foldPlace)
    expect(new Set(places).size).toBe(7)
  })
})
