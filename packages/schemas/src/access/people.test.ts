import { describe, expect, it } from "vitest"
import type { GateAccessGroup, GateAccessRules } from "../generated/types"
import {
  isListed,
  namesShown,
  newlyListed,
  personIn,
  personNumber,
  personStandIn,
  readPersonStandIn,
} from "./people"
import type { KnownPerson } from "./people"

const DANA = { address: "dana@yard.example", name: "Dana Whitlock" }
const AVERY = { address: "avery@quinn.example", name: "Avery Quinn" }
const MARINA = {
  address: "desk@blueheron.example",
  name: "Blue Heron Marina",
}

const group = (change: Partial<GateAccessGroup>): GateAccessGroup => ({
  id: "dana",
  kind: "person",
  name: DANA.name,
  match: [DANA.address],
  about: "",
  areas: [],
  showName: true,
  ...change,
})
const marina = group({
  id: "marina",
  kind: "company",
  name: MARINA.name,
  match: ["blueheron.example"],
})
const rules = (...groups: GateAccessGroup[]): GateAccessRules => ({
  edition: 1,
  dial: 3,
  groups,
  lines: [],
})
/** The group without its flag. */
const plain = (one: GateAccessGroup): GateAccessGroup => {
  const rest = { ...one }
  delete rest.showName
  return rest
}

describe("the number in a stand-in", () => {
  it("is the place with its check digit", () => {
    // From Damm's published table: 572 checks to 4.
    expect(personNumber(572)).toBe(5724)
    expect(personStandIn("KQR", personNumber(1))).toBe("[Person KQR13]")
    expect(readPersonStandIn("[Person KQR13]")).toEqual({
      letters: "KQR",
      n: 13,
    })
  })

  it("invariant: one digit changed, or two neighbours swapped, is no stand-in", () => {
    const places = [
      ...Array.from({ length: 300 }, (_, i) => i + 1),
      1_000,
      4_096,
      98_765,
      7_654_321,
      99_999_999,
    ]
    const read = (digits: string) => readPersonStandIn(`[Person KQR${digits}]`)
    for (const place of places) {
      const digits = String(personNumber(place))
      expect(read(digits)?.n).toBe(Number(digits))
      for (let at = 0; at < digits.length; at++) {
        for (const other of "0123456789") {
          if (other === digits[at]) continue
          const slip = digits.slice(0, at) + other + digits.slice(at + 1)
          if (read(slip) !== undefined) throw new Error(`${digits}: ${slip}`)
        }
        const [a = "", b = ""] = [digits[at], digits[at + 1]]
        if (b === "" || a === b) continue
        const swap = digits.slice(0, at) + b + a + digits.slice(at + 2)
        if (read(swap) !== undefined) throw new Error(`${digits}: ${swap}`)
      }
    }
  })

  it.each([
    "[Person KQR3]",
    "[Person KQR013]",
    "[Person KQR0]",
    "[Person KQR]",
    "[Person KQ13]",
    "[Person KQRS13]",
    "[person KQR13]",
    "[Person kqr13]",
    "[Person KQR 13]",
    "[Person  KQR13]",
    "[Company KQR13]",
    "Person KQR13",
    " [Person KQR13]",
    "[Person KQR13]\n",
    "[Person KQR13].",
    "[Person KQR13][Person KQR13]",
    "[Person KQR\uFF11\uFF13]",
    "[Person KQR1234567890]",
    "",
  ])("reads %j as none", (text) => {
    expect(readPersonStandIn(text)).toBeUndefined()
  })
})

describe("whom a piece of text names", () => {
  const people: KnownPerson[] = [
    DANA,
    AVERY,
    { address: "robin.vale@yard.example" },
    { address: "+15550100" },
  ]

  it.each([
    ["Dana Whitlock", DANA],
    ["dana  WHITLOCK", DANA],
    ["\uFF24ana Whit\u200Block", DANA],
    ["Whitlock, Dana", DANA],
    ["Dana", DANA],
    ["DANA@yard.example", DANA],
    ["Robin", people[2]],
    ["+15550100", people[3]],
    ["+1 (555) 0100", people[3]],
  ])("%s", (text, person) => {
    expect(personIn(people, text)).toBe(person)
  })

  it.each([
    ["nobody on it", "Kai"],
    ["a name with a word that is not theirs", "Dana Quinn"],
    ["a part of a word", "Dan"],
    ["nothing", ""],
    ["only signs", "--"],
    ["the site of an address", "yard.example"],
  ])("is nobody for %s", (_, text) => {
    expect(personIn(people, text)).toBeUndefined()
  })

  it("invariant: is nobody when it could be two", () => {
    const other = { address: "dana@elsewhere.example", name: "Dana Moss" }
    expect(personIn([DANA, other], "Dana")).toBeUndefined()
    expect(personIn([DANA, other], "Dana Moss")).toBe(other)
    // Somebody else can call themselves the same.
    const same = { ...DANA, address: "dana@elsewhere.example" }
    expect(personIn([DANA, same], "Dana Whitlock")).toBeUndefined()
    expect(personIn([DANA, same], DANA.address)).toBe(DANA)
  })
})

describe("the owner's list of real names", () => {
  it("knows a person by their address alone", () => {
    const layers = [rules(group({}))]
    expect(isListed(layers, DANA)).toBe(true)
    expect(isListed(layers, { address: "DANA@yard.example" })).toBe(true)
    expect(isListed(layers, { ...DANA, address: AVERY.address })).toBe(false)
    expect(isListed(layers, { name: DANA.name })).toBe(false)
    expect(isListed(layers, { address: "dana+x@yard.example" })).toBe(false)
  })

  it("knows a person by a number", () => {
    const layers = [rules(group({ match: ["+1 555 010 0199"] }))]
    expect(isListed(layers, { address: "+15550100199" })).toBe(true)
    expect(isListed(layers, { address: "+15550100198" })).toBe(false)
  })

  it("invariant: a domain lists only the listed name, and nobody else who writes from it", () => {
    const at = { address: "kai@crew.blueheron.example" }
    for (const kind of ["company", "person"] as const) {
      const layers = [rules({ ...marina, kind })]
      expect(isListed(layers, MARINA)).toBe(true)
      expect(isListed(layers, { ...at, name: "blue heron  MARINA" })).toBe(true)
      expect(isListed(layers, { ...at, name: "Kai Moss" })).toBe(false)
      expect(isListed(layers, at)).toBe(false)
      expect(
        isListed(layers, { ...MARINA, address: "desk@notblueheron.example" })
      ).toBe(false)
    }
  })

  it("lists nobody without the flag, and no topic or kind of sender with it", () => {
    expect(isListed([], DANA)).toBe(false)
    expect(isListed([rules(plain(group({})))], DANA)).toBe(false)
    for (const kind of ["topic", "sender"] as const)
      expect(isListed([rules(group({ kind }))], DANA)).toBe(false)
  })

  it("invariant: a second layer only ever takes off the list", () => {
    const signed = rules(group({ match: [DANA.address, "whitlock.example"] }))
    const home = { address: "d@whitlock.example", name: DANA.name }
    const mail = { address: "mail@whitlock.example", name: DANA.name }
    const both = (over: GateAccessRules) =>
      [DANA, home, mail].map((person) => isListed([signed, over], person))
    expect(both(signed)).toEqual([true, true, true])
    expect(both(rules())).toEqual([false, false, false])
    expect(both(rules(plain(group({}))))).toEqual([false, false, false])
    expect(both(rules(group({ id: "other" })))).toEqual([false, false, false])
    // An entry less, and a narrower one.
    expect(both(rules(group({})))).toEqual([true, false, false])
    expect(both(rules(group({ match: [home.address] })))).toEqual([
      false,
      true,
      false,
    ])
    // What only the second layer says counts for nothing.
    expect(both(rules(group({ match: [AVERY.address] })))).toEqual([
      false,
      false,
      false,
    ])
    expect(isListed([rules(), signed], DANA)).toBe(false)
    expect(namesShown([rules(), signed], [DANA])).toEqual([])
    // Another name is another listing, whichever layer has it.
    expect(isListed([signed, rules(group({ name: "Kai" }))], DANA)).toBe(false)
  })
})

describe("the names that show", () => {
  it("are the listed ones, with the parts of a listed person's name", () => {
    expect(namesShown([rules(group({}), marina)], [DANA, AVERY])).toEqual([
      "Dana Whitlock",
      "Blue Heron Marina",
      "Dana",
      "Whitlock",
    ])
    // What they call themselves on this item shows as well.
    expect(
      namesShown([rules(group({}))], [{ ...DANA, name: "D. Whitlock-Moss" }])
    ).toEqual(["Dana Whitlock", "D. Whitlock-Moss", "Whitlock-Moss"])
  })

  it("invariant: leave out what somebody else on the item bears", () => {
    const layers = [rules(group({}))]
    expect(
      namesShown(layers, [DANA, { ...AVERY, name: "Dana Quinn" }])
    ).toEqual(["Dana Whitlock", "Whitlock"])
    // Someone who takes the listed name hides it for everyone on that item.
    expect(
      namesShown(layers, [DANA, { ...AVERY, name: "dana  whitlock" }])
    ).toEqual([])
    // One with no name is known by their address.
    expect(
      namesShown(layers, [DANA, { address: "dana@quinn.example" }])
    ).toEqual(["Dana Whitlock", "Whitlock"])
  })

  it("invariant: leave out a part that anyone else named on the item has too", () => {
    const layers = [rules(group({}))]
    const parts = (...names: string[]) => namesShown(layers, [DANA], names)
    expect(parts("Dana Whitlock", "dana", "Rowan Hale")).toEqual([
      "Dana Whitlock",
      "Dana",
      "Whitlock",
    ])
    expect(parts("Dana Whitlock", "Dana Quinn")).toEqual([
      "Dana Whitlock",
      "Whitlock",
    ])
  })

  it("are none while nobody is listed", () => {
    expect(namesShown([rules(plain(group({})))], [DANA])).toEqual([])
    expect(namesShown([], [DANA])).toEqual([])
  })
})

describe("what a change adds to the list", () => {
  const added = (before: GateAccessGroup[], after: GateAccessGroup[]) =>
    newlyListed([rules(...before)], [rules(...after)])

  it.each<[string, GateAccessGroup[], GateAccessGroup[], string[]]>([
    ["someone new", [], [group({}), marina], ["dana", "marina"]],
    ["the flag", [plain(group({}))], [group({})], ["dana"]],
    ["another name", [group({})], [group({ name: "Dana Moss" })], ["dana"]],
    [
      "one more address",
      [group({})],
      [group({ match: [DANA.address, "d@moss.example"] })],
      ["dana"],
    ],
    [
      "a whole domain",
      [{ ...marina, match: ["crew.blueheron.example"] }],
      [marina],
      ["marina"],
    ],
    [
      "a person where a company was",
      [{ ...marina, match: [MARINA.address] }],
      [{ ...marina, match: [MARINA.address], kind: "person" }],
      ["marina"],
    ],
    ["nothing", [group({}), marina], [marina, group({})], []],
    [
      "the same name in other letters",
      [group({})],
      [group({ name: "DANA whitlock" })],
      [],
    ],
    ["somebody less", [group({}), marina], [group({})], []],
    [
      "an address inside the domain",
      [marina],
      [{ ...marina, match: ["crew.blueheron.example", MARINA.address] }],
      [],
    ],
    ["the same under another id", [group({})], [group({ id: "d2" })], []],
    [
      "a company where a person was",
      [{ ...marina, match: [MARINA.address], kind: "person" }],
      [{ ...marina, match: [MARINA.address] }],
      [],
    ],
    [
      "an entry that matches nobody",
      [group({})],
      [group({ match: [DANA.address, "??"] })],
      [],
    ],
  ])("%s", (_, before, after, ids) => {
    expect(added(before, after)).toEqual(ids)
  })

  it("counts what a closing took off as new again", () => {
    const layers = [rules(group({})), rules(plain(group({})))]
    expect(newlyListed(layers, [rules(group({}))])).toEqual(["dana"])
  })
})
