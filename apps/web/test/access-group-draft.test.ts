import { describe, expect, test } from "vitest"
import { accessRulesProblem, validateGateAccessRules } from "@eido/schemas"
import { exampleFor } from "../lib/access/examples"
import {
  draftOf,
  EMPTY_GROUP,
  groupFrom,
  matchEntry,
} from "../lib/access/group-draft"
import { accessRules, BOATS, ROWAN, YARD } from "./fixtures/access"

test.each([
  [" Rowan@Example.COM ", "rowan@example.com"],
  ["@example.org", "example.org"],
  ["mail.example.org", "mail.example.org"],
  ["+1 (555) 555-0142", "+15555550142"],
  ["555.555.0142", "5555550142"],
  ["12345", undefined],
  ["rowan", undefined],
  ["rowan hale@example.com", undefined],
  ["rowan@localhost", undefined],
])("%s is kept as %s", (typed, kept) => {
  expect(matchEntry(typed)).toBe(kept)
})

describe("the group a form makes", () => {
  const rules = accessRules()

  test("a person, matched by each entry once, with an id nobody has", () => {
    const made = groupFrom(
      {
        ...EMPTY_GROUP,
        name: " Rowan Hale ",
        match: "Rowan@example.com, rowan@example.com\n555 555 0142",
      },
      rules
    )
    expect(made).toEqual({
      group: {
        id: "rowan-hale-2",
        kind: "person",
        name: "Rowan Hale",
        match: ["rowan@example.com", "5555550142"],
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
          name: "Örtliche Häfen",
          match: "left@example.com",
          about: " harbours ",
          areas: ["docs", "email"],
        },
        rules
      )
    ).toEqual({
      group: {
        id: "ortliche-hafen",
        kind: "topic",
        name: "Örtliche Häfen",
        match: [],
        about: "harbours",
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
      groupFrom({ ...EMPTY_GROUP, name: "山田", match: "example.org" }, rules)
    ).toMatchObject({ group: { id: "group", name: "山田" } })
  })

  test.each([
    ["no name", { ...EMPTY_GROUP, match: "example.org" }, "name"],
    ["no address", { ...EMPTY_GROUP, name: "A" }, "match"],
    ["not an address", { ...EMPTY_GROUP, name: "A", match: "nobody" }, "match"],
    [
      "too many addresses",
      {
        ...EMPTY_GROUP,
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
    const typed = { ...EMPTY_GROUP, name: "A", match: "example.org" }
    expect(groupFrom(typed, full)).toMatchObject({ problem: { field: "name" } })
    expect(groupFrom(typed, full, full.groups[0])).toMatchObject({
      group: { id: "p-0" },
    })
  })
})

test("the example comes from the person or company selected, so their line is the one tested", () => {
  expect(exampleFor("email", ROWAN).who).toBe("Rowan Hale <rowan@example.com>")
  expect(exampleFor("email", YARD).who).toBe("Example Yard <mail@example.org>")
  expect(exampleFor("texts", { ...ROWAN, match: ["+15555550142"] }).who).toBe(
    "Rowan Hale <+15555550142>"
  )
  expect(exampleFor("email", BOATS)).toEqual(exampleFor("email", undefined))
})
