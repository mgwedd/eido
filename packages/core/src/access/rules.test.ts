import type { AccessArea } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import {
  layer,
  line,
  personGroup,
  senderGroup,
  topicGroup,
} from "./access.test-support"
import {
  accessTo,
  judgementsFor,
  opensArea,
  preparationFor,
  readersIn,
} from "./rules"
import { SENSITIVE_TOPIC } from "./topics"

const ADA = "ada@example.com"
const item = (
  over: Partial<Parameters<typeof accessTo>[1]> = {}
): Parameters<typeof accessTo>[1] => ({
  area: "email",
  id: "one",
  addresses: [ADA],
  others: [],
  senderKinds: ["written"],
  ...over,
})
const garden = topicGroup("garden", "Garden", ["email", "texts"])
const tax = topicGroup("tax", "Tax", ["email"])
const ada = personGroup("ada", [ADA])
const known = senderGroup("known", ["written"])
const none = { topics: [], unjudged: [] }

/** The ids of what the model is asked about an item, or undefined when nothing could open it. */
const asked = (
  rules: ReturnType<typeof layer>,
  over: Parameters<typeof item>[0] = {}
) => judgementsFor([rules], item(over), "claude", 30)?.map(({ id }) => id)

describe("what the model is asked before a line can apply", () => {
  it.each<[string, string, AccessArea, string[] | undefined]>([
    ["a topic", "group:garden", "email", ["garden"]],
    ["a topic in this area", "group:email/garden", "email", ["garden"]],
    ["a topic in another area", "group:texts/garden", "email", undefined],
    ["a topic from someone on it", "group:garden+ada", "email", ["garden"]],
    [
      "a topic from a kind of sender",
      "group:email/garden+known",
      "email",
      ["garden"],
    ],
    ["a topic from someone else", "group:garden+cleo", "email", undefined],
  ])("%s", (_, thing, area, topics) => {
    const rules = layer(
      [line(thing, 80)],
      [garden, ada, known, personGroup("cleo", ["cleo@example.com"])]
    )
    expect(asked(rules, { area })).toEqual(topics)
  })

  it.each<[string, string]>([
    ["a topic in another area", "group:texts/garden"],
    ["a topic from someone who is not on it", "group:garden+cleo"],
  ])("nothing about %s, while the area is open", (_, thing) => {
    const rules = layer(
      [line("area:email", 80), line(thing, 0)],
      [garden, personGroup("cleo", ["cleo@example.com"])]
    )
    expect(asked(rules)).toEqual([])
  })

  it("nothing about a person, though the owner named them for mail alone", () => {
    const rules = layer([line("group:ada", 80)], [{ ...ada, areas: ["email"] }])
    expect(asked(rules)).toEqual([])
  })

  it("nothing when only an unknown sender could let it be opened", () => {
    const rules = layer([line("group:known", 80)], [known])
    expect(asked(rules)).toEqual([])
    expect(asked(rules, { senderKinds: undefined })).toBeUndefined()
    expect(asked(rules, { senderKinds: ["new"] })).toBeUndefined()
  })

  it("a topic for each sender when only both together open it", () => {
    const cleo = "cleo@example.com"
    const rules = layer(
      [
        line("group:ada", 0),
        line("group:cleo", 0),
        line("group:garden+ada", 80),
        line("group:tax+cleo", 80, ["sensitive"]),
      ],
      [garden, tax, ada, personGroup("cleo", [cleo])]
    )
    const both = item({ addresses: [ADA, cleo] })
    const sure = (...ids: string[]) =>
      accessTo(
        [rules],
        both,
        { topics: ids.map((group) => ({ group, sure: 100 })), unjudged: [] },
        "claude"
      ).see
    expect([sure("garden"), sure("tax"), sure("garden", "tax")]).toEqual([
      0, 0, 80,
    ])
    expect(asked(rules, { addresses: [ADA, cleo] })).toEqual([
      SENSITIVE_TOPIC.id,
      "garden",
      "tax",
    ])
  })
})

describe("who an item is matched to", () => {
  const phone = "+15550100123"
  const rules = layer([line("group:mira", 80)], [personGroup("mira", [phone])])

  it("takes a phone number from a text, never from a mail's header", () => {
    const see = (area: AccessArea) =>
      accessTo([rules], item({ area, addresses: [phone] }), none, "claude").see
    expect(see("texts")).toBe(80)
    expect(see("email")).toBe(0)
  })

  it("invariant: a kind of sender that is not known closes, and never opens", () => {
    const at = (area: number, kind: number) =>
      accessTo(
        [layer([line("area:email", area), line("group:known", kind)], [known])],
        item({ senderKinds: undefined }),
        none,
        "claude"
      ).see
    expect(at(10, 100)).toBe(10)
    expect(at(100, 10)).toBe(10)
  })
})

describe("what the model is asked about a conversation with several people", () => {
  const mira = "+15555550123"
  const tobin = "tobin@example.invalid"
  const people = [personGroup("mira", [mira]), personGroup("tobin", [tobin])]
  const about = (all: number, ...lines: ReturnType<typeof line>[]) =>
    asked(layer([line("area:texts", all), ...lines], [garden, ...people]), {
      area: "texts",
      addresses: [],
      others: [mira, tobin],
    })

  it("is nothing when only lines for people could open it, who never open a group", () => {
    expect(
      about(0, line("group:mira", 100), line("group:tobin", 100))
    ).toBeUndefined()
    expect(about(0, line("group:garden+mira", 100))).toBeUndefined()
  })

  it("is nothing when a line for one of them closes it, whoever writes", () => {
    expect(about(100)).toEqual([])
    expect(about(100, line("group:tobin", 0))).toBeUndefined()
  })
})

describe("the readers of the rules", () => {
  it("open an area by a line or by the dial, whoever it is for", () => {
    const known = ["claude", "apple", "lumo", "anthropic", "openai", "gemini"]
    expect(readersIn([layer()])).toEqual(known)
    expect(readersIn([layer([line("area:texts", 5, [], "other")])])).toEqual([
      ...known,
      "other",
    ])
    expect(opensArea([layer()], "texts")).toBe(false)
    expect(opensArea([layer([], [], 1)], "texts")).toBe(false)
    expect(opensArea([layer([], [], 2)], "texts")).toBe(true)
    expect(
      opensArea([layer([line("area:texts", 5, [], "other")])], "texts")
    ).toBe(true)
    // eido itself is on the Mac: what it may do gives nothing away.
    expect(
      opensArea(
        [layer([{ party: "eido", thing: "area:texts", act: 2 }])],
        "texts"
      )
    ).toBe(false)
  })

  it("get a summary by the closest line, for a sender as much as for a topic", () => {
    const rules = layer(
      [line("group:known", 45), line("group:garden+known", 80)],
      [garden, known]
    )
    const plan = preparationFor([rules], {
      ...item(),
      length: 9_000,
      about: "x",
    })
    const lengths = (sure: number) =>
      plan
        ?.summaries(
          { topics: [{ group: "garden", sure }], unjudged: [] },
          false
        )
        .map(({ length }) => length)
    // 9,000 characters at 45 and at 80 on the scale: 3,000 and the most there is.
    expect(lengths(0)).toEqual([2_800])
    expect(lengths(90)).toEqual([4_000])
  })
})
