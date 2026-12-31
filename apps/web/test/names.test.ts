import { describe, expect, test } from "vitest"
import {
  hideAgain,
  kindOf,
  planFor,
  READERS,
  readerName,
  shownGroups,
} from "../lib/names/shown"
import { accessRules, GARDEN, NURSERY, ROWAN } from "./fixtures/access"
import { DRAWN_DANA, SHOWN_MARINA } from "./fixtures/names"

const rules = accessRules()
const plan = (name: string, entry: string, over = rules) =>
  planFor({ name, entry }, over)

test("the readers are the parties outside the Mac, by the name eido gives them", () => {
  expect(READERS).toBe("Claude")
  expect(readerName("claude")).toBe("Claude")
  expect(readerName("another")).toBe("another")
})

test.each([
  ["dana@yard.example", "person"],
  ["+1 555 010 0123", "person"],
  ["blueheron.example", "company"],
  ["@blueheron.example", "company"],
  ["blueher", "person"],
  ["", "person"],
])("%s is that of a %s", (entry, kind) => expect(kindOf(entry)).toBe(kind))

describe("whose name to show", () => {
  test("someone new becomes a group of their own, which counts everywhere", () => {
    expect(plan(" Dana Whitlock ", "Dana@Yard.example ")).toEqual({
      known: false,
      group: {
        id: "shown-dana-whitlock",
        kind: "person",
        name: "Dana Whitlock",
        match: ["dana@yard.example"],
        about: "",
        areas: [],
        showName: true,
      },
    })
    expect(plan("Blue Heron Marina", "blueheron.example")).toEqual({
      known: false,
      group: SHOWN_MARINA,
    })
  })

  test("a person the rules have is flagged there, whatever name is typed", () => {
    const have = accessRules({ groups: [GARDEN, DRAWN_DANA] })
    expect(plan("Dana Whitlock", "dana@yard.example", have)).toEqual({
      known: true,
      group: { ...DRAWN_DANA, showName: true },
    })
    expect(plan("", "dana@yard.example", have)).toEqual({
      known: true,
      group: { ...DRAWN_DANA, showName: true },
    })
  })

  test("a company the rules have is flagged under its name; another name is another entry", () => {
    expect(plan("example nursery", "example.org")).toEqual({
      known: true,
      group: { ...NURSERY, showName: true },
    })
    expect(plan("Nursery Office", "example.org")).toMatchObject({
      known: false,
      group: {
        kind: "company",
        name: "Nursery Office",
        match: ["example.org"],
      },
    })
  })

  test("one person at a company the rules have is a person, and the company stays hidden", () => {
    expect(plan("Dana Whitlock", "dana@example.org")).toMatchObject({
      known: false,
      group: { kind: "person", match: ["dana@example.org"] },
    })
  })

  test.each([
    ["Dana", "a@yard.example, b@yard.example", "match", "Add one at a time."],
    ["", "dana@yard.example", "name", "Give it a name."],
    ["Dana", "", "match", "Add an email address, a domain or a phone number."],
    [
      "Dana",
      "somewhere",
      "match",
      "“somewhere” is not an email address, a domain or a phone number.",
    ],
  ])("%j with %j is not saved", (name, entry, field, message) =>
    expect(plan(name, entry)).toEqual({ problem: { field, message } })
  )

  test("a name that shows already is not added twice", () => {
    const have = accessRules({ groups: [{ ...DRAWN_DANA, showName: true }] })
    expect(plan("Dana Whitlock", "dana@yard.example", have)).toEqual({
      problem: { field: "match", message: "Dana W always shows already." },
    })
  })

  test("a mail provider's whole domain says nobody's name, and a group with one in it is left", () => {
    expect(plan("Kai Moss", "@Gmail.com")).toEqual({
      problem: {
        field: "match",
        message:
          "Anyone can have an address at gmail.com. Add their own address instead.",
      },
    })
    const wide = {
      ...DRAWN_DANA,
      match: ["dana@gmail.com", "gmail.com"],
    }
    expect(
      plan("Dana", "dana@gmail.com", accessRules({ groups: [wide] }))
    ).toMatchObject({
      known: false,
      group: { id: "shown-dana", match: ["dana@gmail.com"], showName: true },
    })
  })

  test("full rules say so by the name, and a group they have can still be flagged", () => {
    const full = accessRules({
      groups: Array.from({ length: 300 }, (_, n) =>
        n === 0 ? DRAWN_DANA : { ...GARDEN, id: `t${String(n)}` }
      ),
    })
    expect(plan("Avery Quinn", "avery@yard.example", full)).toEqual({
      problem: { field: "name", message: "At most 300. Remove one first." },
    })
    expect(plan("Dana", "dana@yard.example", full)).toMatchObject({
      known: true,
    })
  })
})

describe("hiding a name again", () => {
  const line = { party: "claude", thing: "group:shown-blue-heron-marina" }

  test("leaves nothing of a group made for it", () =>
    expect(
      hideAgain(accessRules({ groups: [ROWAN, SHOWN_MARINA] }), SHOWN_MARINA)
    ).toEqual(accessRules({ groups: [ROWAN] })))

  const { showName: shows, ...hidden } = SHOWN_MARINA
  test.each([
    ["a line names", { lines: [{ ...line, act: 0 as const }] }, hidden],
    ["was narrowed since", {}, { ...hidden, areas: ["email" as const] }],
    [
      "got another address since",
      {},
      { ...hidden, match: [...hidden.match, "dock@heron.example"] },
    ],
    ["the owner drew", {}, DRAWN_DANA],
  ])("invariant: keeps a group that %s, without the flag", (_, over, kept) => {
    const group = { ...kept, showName: shows }
    expect(hideAgain(accessRules({ ...over, groups: [group] }), group)).toEqual(
      accessRules({ ...over, groups: [kept] })
    )
  })
})

describe("who is on the list", () => {
  const listed = accessRules({
    groups: [{ ...DRAWN_DANA, showName: true }, ROWAN, SHOWN_MARINA],
  })

  test("is by name, and only what is flagged", () =>
    expect(shownGroups(listed).map(({ name }) => name)).toEqual([
      "Blue Heron Marina",
      "Dana W",
    ]))
})
