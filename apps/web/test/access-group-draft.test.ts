import { describe, expect, test } from "vitest"
import {
  ACCESS_AREAS,
  accessRulesProblem,
  decide,
  validateGateAccessRules,
  type GateAccessGroup,
} from "@eido/schemas"
import {
  ACCESS_EXAMPLES,
  EXAMPLE_PARTY,
  EXAMPLE_RULES,
  exampleFor,
  TOPIC_EXAMPLES,
} from "../lib/access/examples"
import {
  draftOf,
  EMPTY_GROUP,
  groupFrom,
  matchEntry,
} from "../lib/access/group-draft"
import { accessRules, NEW, ROWAN, WRITTEN, NURSERY } from "./fixtures/access"

test.each([
  [" Rowan@Example.COM ", "rowan@example.com"],
  ["@example.org", "example.org"],
  ["mail.example.org", "mail.example.org"],
  ["+1 (555) 555-0142", "+15555550142"],
  ["0044 20 7946 0958", "00442079460958"],
  // Dialled inside one country, it would match nobody.
  ["555.555.0142", undefined],
  ["030/901820", undefined],
  ["５５５ ５５５ ０１４２", undefined],
  // A short code has none to leave out.
  ["555 01", "55501"],
  ["+４４ 20 7946 0958", "+442079460958"],
  ["+12", undefined],
  ["rowan", undefined],
  ["rowan hale@example.com", undefined],
  ["rowan@localhost", undefined],
])("%s is kept as %s", (typed, kept) => {
  expect(matchEntry(typed)).toBe(kept)
})

const PERSON = { ...EMPTY_GROUP, kind: "person" as const }

describe("the group a form makes", () => {
  const rules = accessRules()

  test("a kind of sender comes first, with nothing to type, and is there once", () => {
    const made = groupFrom({ ...EMPTY_GROUP, sender: "written" }, rules)
    expect(made).toEqual({ group: WRITTEN })
    const next = { ...rules, groups: [...rules.groups, WRITTEN] }
    expect(accessRulesProblem(next)).toBeUndefined()
    expect(groupFrom({ ...EMPTY_GROUP, sender: "written" }, next)).toEqual({
      group: next.groups[3],
    })
    // Somebody may have the kind's own name for an id already.
    expect(
      groupFrom(
        { ...EMPTY_GROUP, sender: "new" },
        accessRules({ groups: [{ ...ROWAN, id: "new", name: "New" }] })
      )
    ).toMatchObject({ group: { id: "new-2", match: ["new"] } })
  })

  test("a mail provider's whole domain stays with a name only while the name can be hidden", () => {
    const wide = (editing: GateAccessGroup) =>
      groupFrom(
        { ...draftOf(editing), match: "rowan@example.com, gmail.com" },
        rules,
        editing
      )
    expect(wide(ROWAN)).toMatchObject({
      group: { match: ["rowan@example.com", "gmail.com"] },
    })
    const problem = {
      field: "match",
      message:
        "Anyone can have an address at gmail.com. Add their own address instead.",
    }
    expect(wide({ ...ROWAN, showName: true })).toEqual({ problem })
  })

  test("a real name that always shows still does after an edit, and a topic has none", () => {
    const listed = { ...ROWAN, showName: true as const }
    const edited = (editing: GateAccessGroup) =>
      groupFrom(
        { ...draftOf(editing), name: "Rowan H", areas: ACCESS_AREAS },
        rules,
        editing
      )
    expect(edited(listed)).toEqual({ group: { ...listed, name: "Rowan H" } })
    expect(edited(ROWAN)).toEqual({ group: { ...ROWAN, name: "Rowan H" } })
    const topic = groupFrom(
      { ...draftOf(listed), kind: "topic", areas: ACCESS_AREAS },
      rules,
      listed
    )
    expect(topic).toMatchObject({ group: { kind: "topic" } })
    expect(topic).not.toHaveProperty("group.showName")
  })

  test("a person, matched by each entry once, with an id nobody has", () => {
    const made = groupFrom(
      {
        ...PERSON,
        name: " Rowan Hale ",
        match: "Rowan@example.com, rowan@example.com\n+1 555 555 0142",
      },
      rules
    )
    expect(made).toEqual({
      group: {
        id: "rowan-hale-2",
        kind: "person",
        name: "Rowan Hale",
        match: ["rowan@example.com", "+15555550142"],
        about: "",
        areas: [],
      },
    })
    if (!("group" in made)) throw new Error("not made")
    const next = { ...rules, groups: [...rules.groups, made.group] }
    expect(validateGateAccessRules(next).ok).toBe(true)
    expect(accessRulesProblem(next)).toBeUndefined()
  })

  test("a topic keeps its words and areas and drops addresses typed before", () => {
    expect(
      groupFrom(
        {
          kind: "topic",
          name: "Örtliche Gärten",
          match: "left@example.com",
          about: " gardens ",
          areas: ["docs", "email"],
        },
        rules
      )
    ).toEqual({
      group: {
        id: "ortliche-garten",
        kind: "topic",
        name: "Örtliche Gärten",
        match: [],
        about: "gardens",
        areas: ["email", "docs"],
      },
    })
  })

  test("changing one keeps its id and the areas it counts in", () => {
    const narrowed = { ...ROWAN, areas: ["texts" as const] }
    expect(
      groupFrom({ ...draftOf(narrowed), name: "R. Hale" }, rules, narrowed)
    ).toEqual({ group: { ...narrowed, name: "R. Hale" } })
  })

  test("a name in letters the id cannot hold still gets one", () => {
    expect(
      groupFrom({ ...PERSON, name: "山田", match: "example.org" }, rules)
    ).toMatchObject({ group: { id: "group", name: "山田" } })
  })

  test("a new topic is looked for everywhere but in the memories", () => {
    expect(
      groupFrom({ ...EMPTY_GROUP, kind: "topic", name: "Seedlings" }, rules)
    ).toMatchObject({
      group: { areas: ACCESS_AREAS.filter((area) => area !== "memories") },
    })
  })

  test("a number with no country code is refused, but one from before stays", () => {
    const typed = { ...PERSON, name: "A", match: "555 555 0142" }
    expect(groupFrom(typed, rules)).toEqual({
      problem: {
        field: "match",
        message: "Start 555 555 0142 with + and its country code.",
      },
    })
    const old = { ...ROWAN, match: ["5555550142"] }
    expect(groupFrom(draftOf(old), rules, old)).toEqual({ group: old })
  })

  test.each([
    ["no kind of sender", EMPTY_GROUP, "sender"],
    ["no name", { ...PERSON, match: "example.org" }, "name"],
    ["no address", { ...PERSON, name: "A" }, "match"],
    ["not an address", { ...PERSON, name: "A", match: "nobody" }, "match"],
    [
      "too many addresses",
      {
        ...PERSON,
        name: "A",
        match: Array.from(
          { length: 21 },
          (_, n) => `a${String(n)}@example.com`
        ).join(","),
      },
      "match",
    ],
    [
      "a topic looked for nowhere",
      { ...EMPTY_GROUP, kind: "topic" as const, name: "A", areas: [] },
      "areas",
    ],
  ])("%s is refused where it is wrong", (_, draft, field) => {
    expect(groupFrom(draft, rules)).toMatchObject({ problem: { field } })
  })

  test("the 301st is refused, and changing one of 300 is not", () => {
    const full = accessRules({
      groups: Array.from({ length: 300 }, (_, n) => ({
        ...ROWAN,
        id: `p-${String(n)}`,
      })),
      lines: [],
    })
    const typed = { ...PERSON, name: "A", match: "example.org" }
    expect(groupFrom(typed, full)).toMatchObject({ problem: { field: "name" } })
    expect(groupFrom({ ...EMPTY_GROUP, sender: "new" }, full)).toMatchObject({
      problem: { field: "sender" },
    })
    expect(groupFrom(typed, full, full.groups[0])).toMatchObject({
      group: { id: "p-0" },
    })
  })
})

describe("the example is one the rule selected decides", () => {
  const topic = (name: string, about = ""): GateAccessGroup => ({
    id: name.toLowerCase(),
    kind: "topic",
    name,
    match: [],
    about,
    areas: ["email"],
  })
  const email = (
    parts: Parameters<typeof exampleFor>[1],
    groups: GateAccessGroup[] = []
  ) => exampleFor("email", parts, groups)

  test("it comes from the sender selected", () => {
    const who = (group: GateAccessGroup) => email({ who: group }).who
    expect(who(ROWAN)).toBe("Rowan Hale <rowan@example.com>")
    expect(who(NURSERY)).toBe("Example Nursery <mail@example.org>")
    expect(who({ ...ROWAN, match: ["+15555550142"] })).toBe(
      "Rowan Hale <+15555550142>"
    )
    expect(who(NEW)).toBe("A stranger <hello@stranger.example>")
    // A kind of sender a newer eido knows still has a text to test.
    expect(who({ ...NEW, match: ["later"] })).toBe(email({}).who)
  })

  test("a made-up sender stands for the kind selected, or none; of a real one nothing is said", () => {
    expect(email({ who: NEW }).senderKinds).toEqual(["new"])
    expect(email({ who: ROWAN })).not.toHaveProperty("senderKinds")
    expect(email({ who: NURSERY })).not.toHaveProperty("senderKinds")
    expect(email({}, [NEW]).senderKinds).toEqual([])
  })

  test("for an area it is about none of the owner's topics there", () => {
    const usual = email({}).text
    expect(usual).toContain("window cleaners")
    expect(email({}, [topic("Chess", "openings and clubs")]).text).toBe(usual)
    expect(email({}, [topic("Home", "the house and repairs")]).text).toContain(
      "the visit is booked"
    )
    // Looked for somewhere else, the topic decides nothing here.
    expect(email({}, [{ ...topic("House"), areas: ["docs"] }]).text).toBe(usual)
  })

  test("for a topic it is about that topic", () => {
    const garden = email({ topic: topic("Garden", "plots and plants") })
    expect(garden.about).toBe("Garden")
    expect(garden.text).toContain("This is about plots and plants.")
    const taxes = email({ topic: topic("Taxes"), who: ROWAN })
    expect(taxes.who).toBe("Rowan Hale <rowan@example.com>")
    expect(taxes.text).toContain("This is about Taxes.")
  })
})

test("at most one person is named in the examples", () => {
  const named = new Set(
    Object.values(ACCESS_EXAMPLES)
      .flat()
      .flatMap(({ who, about, text }) =>
        [who, about, text].join("\n").match(/\bRowan Hale\b|\bDr\. \w+/g)
      )
  )
  named.delete(null)
  expect([...named]).toEqual(["Rowan Hale"])
})

test("the example agent gets every word about one topic and nothing about another", () => {
  expect(accessRulesProblem(EXAMPLE_RULES)).toBeUndefined()
  const gets = TOPIC_EXAMPLES.map(({ id, says }) => {
    const { see, hide, act } = decide(
      [EXAMPLE_RULES],
      { area: "email", groups: [{ id, sure: 90 }] },
      EXAMPLE_PARTY.id
    )
    return { says, see, hide: hide.length, act }
  })
  expect(gets).toEqual([
    {
      says: "An outside agent gets every word of email that looks to be about Garden from anyone, with nothing else hidden, and may change nothing.",
      see: 100,
      hide: 0,
      act: 0,
    },
    {
      says: "An outside agent gets nothing from email that looks to be about Health from anyone, and may change nothing.",
      see: 0,
      hide: 6,
      act: 0,
    },
  ])
})
