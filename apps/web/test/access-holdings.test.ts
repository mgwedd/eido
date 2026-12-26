import { describe, expect, test } from "vitest"
import type { GateAccessGroup } from "@eido/schemas"
import { changeRows } from "../lib/access/changes"
import { changesOf, saveGroup, setReading } from "../lib/access/draft"
import {
  entriesOf,
  signedGroupChanges,
  holdingsOf,
} from "../lib/access/holdings"
import {
  accessRules,
  accessView,
  GARDEN,
  NEW,
  NURSERY,
  ROWAN,
} from "./fixtures/access"

const change = (
  group: GateAccessGroup,
  over: Parameters<typeof accessView>[0] = {}
) => {
  const view = accessView(over)
  return signedGroupChanges(view, saveGroup(view.rules, group))
}

describe("what a group stands for", () => {
  test("addresses, what a topic is about, and a kind of sender only where its name says less", () => {
    expect(entriesOf(ROWAN)).toEqual(["rowan@example.com"])
    expect(entriesOf(GARDEN)).toEqual(["plots, plants and beds"])
    expect(entriesOf(NEW)).toEqual([])
    expect(entriesOf({ ...NEW, name: "Strangers" })).toEqual([NEW.name])
  })

  test("a rule has those of its topic and its sender, and one about an area has none", () => {
    const rules = accessRules()
    expect(
      holdingsOf(rules, "group:garden+rowan-hale").map(({ entries }) => entries)
    ).toEqual([["plots, plants and beds"], ["rowan@example.com"]])
    expect(holdingsOf(rules, "area:email")).toEqual([])
  })

  test("the line of a change has them", () => {
    const saved = accessRules()
    const draft = setReading(
      saved,
      { thing: "group:example-nursery", party: "claude" },
      { see: 100, hide: [] },
      "email"
    )
    const rows = changeRows(saved, draft, changesOf(saved, draft))
    expect(rows.length).toBeGreaterThan(0)
    for (const { holdings } of rows)
      expect(holdings.map(({ entries }) => entries)).toEqual([["example.org"]])
  })
})

describe("the groups that differ from what was last signed", () => {
  test("none while all are as they were", () => {
    expect(signedGroupChanges(accessView(), accessRules())).toEqual([])
    expect(
      change({ ...ROWAN }, { signed: accessRules({ lines: [] }) })
    ).toEqual([])
  })

  test("each address put in or taken out is said, and a new name with the old one", () => {
    expect(
      change({
        ...ROWAN,
        name: "Rowan",
        match: ["rowan@example.org", "example.net"],
      })
    ).toEqual([
      {
        id: "rowan-hale",
        name: "Rowan",
        what: "Changed",
        parts: [
          { label: "Was called", entries: ["Rowan Hale"] },
          { label: "Added", entries: ["rowan@example.org", "example.net"] },
          { label: "Taken out", entries: ["rowan@example.com"] },
        ],
      },
    ])
  })

  test("what a topic is about and where it counts are said both ways", () => {
    const [topic] = change({ ...GARDEN, about: "sheds", areas: ["docs"] })
    expect(topic?.parts).toEqual([
      { label: "Is about", entries: ["sheds"] },
      { label: "Was about", entries: ["plots, plants and beds"] },
      { label: "Counts in", entries: ["Documents"] },
      { label: "Counted in", entries: ["Email", "Documents"] },
    ])
  })

  test("it is against the rules last signed, also where those in force are the same", () => {
    const signed = accessRules({
      groups: [
        { ...ROWAN, match: ["rowan@example.net"] },
        NURSERY,
        GARDEN,
        NEW,
      ],
    })
    const view = accessView({ signed })
    expect(
      signedGroupChanges(view, view.rules).map(({ name, what }) => [name, what])
    ).toEqual([
      ["Rowan Hale", "Changed"],
      [NEW.name, "Taken out"],
    ])
  })

  test("nobody signed rules that failed their check, so each group is new", () => {
    const view = accessView({ verified: false })
    expect(
      signedGroupChanges(view, view.rules).map(({ what }) => what)
    ).toEqual(["New", "New", "New"])
  })
})
