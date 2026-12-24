import { describe, expect, test } from "vitest"
import {
  accessOffers,
  accessRulesProblem,
  opensAccess,
  sentenceText,
  type GateAccessLine,
  type GateAccessRules,
} from "@eido/schemas"
import {
  areasFor,
  dialNameOf,
  dialOf,
  extrasOf,
  nameOf,
  onlyCloses,
  partsOf,
  placeOf,
  saveGroup,
  thingOf,
} from "../lib/access/draft"
import {
  fillBlank,
  kindChoice,
  offerWords,
  placeRule,
  SEE_STOPS,
  sentenceOf,
  stopOf,
  type Filled,
  type ShownPair,
} from "../lib/access/sentence"
import {
  accessRules,
  GARDEN,
  NEW,
  ROWAN,
  WRITTEN,
  NURSERY,
} from "./fixtures/access"

const groups = [ROWAN, NURSERY, GARDEN, WRITTEN, NEW]
const rulesWith = (
  lines: Omit<GateAccessLine, "party">[] = [],
  dial = 3
): GateAccessRules =>
  accessRules({
    dial,
    groups,
    lines: lines.map((line) => ({ party: "claude", ...line })),
  })
const at = (thing: string, over: Partial<ShownPair> = {}): ShownPair => ({
  thing,
  party: "claude",
  area: "email",
  ...over,
})
const say = (rules: GateAccessRules, shown: ShownPair) =>
  sentenceText(sentenceOf(rules, shown))
function fill(rules: GateAccessRules, shown: ShownPair, filled: Filled) {
  const next = fillBlank(rules, shown, filled)
  if (next === undefined) throw new Error("not filled")
  expect(accessRulesProblem(next.rules)).toBeUndefined()
  return next
}

describe("combined things", () => {
  const rules = rulesWith()
  test.each([
    ["area:money", "Money"],
    ["group:garden", "Garden"],
    ["group:docs/garden", "Garden in Documents"],
    ["group:garden+rowan-hale", "Garden from Rowan Hale"],
    [
      "group:email/garden+written",
      "Garden from anyone I’ve written to in Email",
    ],
    ["item:docs:a:b", "One item in Documents"],
  ])("%s is read and written the same way, and called %s", (thing, name) => {
    const parts = partsOf(rules, thing)
    expect(parts && thingOf(parts)).toBe(thing)
    expect(nameOf(rules, thing)).toBe(name)
  })

  test("one that names a group that is gone is nothing", () => {
    expect(partsOf(rules, "group:garden+gone")).toBeUndefined()
    expect(partsOf(rules, "area:photos")).toBeUndefined()
    expect(thingOf({})).toBeUndefined()
  })

  test("it counts only where each part does, and is looked at there", () => {
    const away = { ...ROWAN, areas: ["docs" as const, "texts" as const] }
    const narrowed = saveGroup(rules, away)
    expect(areasFor({ topic: GARDEN, who: away })).toEqual(["docs"])
    expect(placeOf(narrowed, "group:garden+rowan-hale", "email")).toEqual({
      area: "docs",
      groups: [
        { id: "garden", sure: 100 },
        { id: "rowan-hale", sure: 100 },
      ],
    })
  })

  test("the graph lists the groups, then the combinations with a rule, once each", () => {
    expect(
      extrasOf(
        rulesWith([
          { thing: "area:email", act: 0 },
          { thing: "group:garden", act: 0 },
          { thing: "group:garden+written", act: 0 },
        ])
      )
    ).toEqual([
      "group:rowan-hale",
      "group:example-nursery",
      "group:garden",
      "group:written",
      "group:new",
      "group:garden+written",
    ])
  })

  test("only a kind anybody can be never opens", () => {
    expect(onlyCloses(rules, "group:garden+new")).toBe(true)
    expect(onlyCloses(rules, "group:written")).toBe(false)
    expect(onlyCloses(rules, "group:rowan-hale")).toBe(false)
  })
})

describe("editions", () => {
  test("the dial has the stops of the edition the rules were signed under", () => {
    expect(dialNameOf(accessRules({ dial: 2 }))).toBe("Guarded")
    expect(dialOf(accessRules({ edition: 1 }))).toHaveLength(6)
    // One this eido does not have falls back to the newest names.
    expect(dialNameOf(accessRules({ edition: 999, dial: 2 }))).toBe("Guarded")
  })
})

describe("the sentence of what is on screen", () => {
  test("with no rule of its own, it is about the area it is looked at in", () => {
    expect(
      say(rulesWith(), at("group:example-nursery", { area: "texts" }))
    ).toBe(
      "Claude gets who, when and the subject of texts about any topic from Example Nursery, with account and other numbers, sensitive subjects, contact details and amounts hidden."
    )
  })

  test("what a rule for every area leaves out is the usual, not one area's", () => {
    const acts = rulesWith([{ thing: "group:example-nursery", act: 1 }])
    expect(say(acts, at("group:example-nursery"))).toBe(
      "Claude gets the usual amount of anything about any topic from Example Nursery, and asks before every change."
    )
    const shut = rulesWith([{ thing: "group:example-nursery", act: 0 }], 0)
    expect(say(shut, at("group:example-nursery"))).toBe(
      "Claude gets the usual amount of anything about any topic from Example Nursery, and may change nothing."
    )
    const reads = rulesWith([
      { thing: "group:example-nursery", see: 0, hide: [] },
    ])
    const parts = sentenceOf(reads, at("group:example-nursery"))
    expect(sentenceText(parts)).toBe(
      "Claude gets nothing from anything about any topic from Example Nursery, and acts as usual."
    )
    expect(parts.at(-2)).toEqual({
      blank: "act",
      text: "acts as usual",
      empty: true,
    })
  })

  test("in one area it says what is there, whatever half the rule sets", () => {
    const rules = rulesWith([{ thing: "group:email/example-nursery", act: 2 }])
    expect(say(rules, at("group:email/example-nursery"))).toMatch(
      /^Claude gets a short summary of email .* asks only when a change matters\.$/
    )
  })

  test("the stops of the amount read as the sentence does", () => {
    expect(SEE_STOPS.map(({ text }) => text)).toEqual([
      "nothing",
      "only a count",
      "only who and when",
      "who, when and the subject",
      "a short summary",
      "a summary",
      "most",
      "every word",
    ])
    expect(stopOf(33)).toBe(45)
    expect(stopOf(99)).toBe(100)
  })
})

describe("filling a blank", () => {
  const LINE = { see: 100, hide: ["numbers" as const], act: 0 as const }

  test("a rule moves with everything it says", () => {
    const rules = rulesWith([{ thing: "group:email/garden", ...LINE }])
    const next = fill(rules, at("group:email/garden"), {
      blank: "who",
      id: "rowan-hale",
    })
    expect(next.at.thing).toBe("group:email/garden+rowan-hale")
    expect(next.rules.lines).toEqual([
      { party: "claude", thing: "group:email/garden+rowan-hale", ...LINE },
    ])
  })

  test("invariant: moved to a kind anyone can be, or to a topic, it opens nothing there", () => {
    const rules = rulesWith([
      { thing: "group:email/written", see: 100, hide: [], act: 2 },
    ])
    const closed = fill(rules, at("group:email/written"), {
      blank: "who",
      id: "new",
    })
    // What Balanced gives in Email, and no more. The act half has nothing left to say.
    expect(closed.rules.lines).toEqual([
      {
        party: "claude",
        thing: "group:email/new",
        see: 45,
        hide: ["numbers", "sensitive", "contact", "amounts"],
      },
    ])
    const topic = fill(rules, at("group:email/written"), {
      blank: "topic",
      id: "garden",
    })
    // The topic cannot let a step go, so it holds nothing back either.
    expect(topic.rules.lines[0]).toMatchObject({
      thing: "group:email/garden+written",
      see: 100,
    })
    expect(topic.rules.lines[0]?.act).toBeUndefined()
  })

  test("invariant: clearing a blank that lets more through counts as opening", () => {
    const rules = rulesWith([
      { thing: "group:email/garden+rowan-hale", see: 100, hide: [] },
    ])
    for (const blank of ["who", "topic", "area"] as const) {
      const next = fill(rules, at("group:email/garden+rowan-hale"), { blank })
      expect(opensAccess([rules], [next.rules], ["claude"]), blank).toBe(true)
    }
  })

  test("with every blank cleared it is the area's own rule", () => {
    const rules = rulesWith([{ thing: "group:garden", ...LINE }])
    const next = fill(rules, at("group:garden", { area: "docs" }), {
      blank: "topic",
    })
    expect(next.at).toMatchObject({ thing: "area:docs", area: "docs" })
    // Claude has no step to take in Documents, so there is nothing to hold back.
    expect(next.rules.lines).toEqual([
      { party: "claude", thing: "area:docs", see: 100, hide: ["numbers"] },
    ])
  })

  test("a default changes nothing by being looked at somewhere else", () => {
    const rules = rulesWith()
    const area = fill(rules, at("group:example-nursery"), {
      blank: "area",
      area: "money",
    })
    expect(area).toEqual({
      rules,
      at: at("group:example-nursery", { area: "money" }),
    })
    const party = fill(rules, at("area:email"), {
      blank: "party",
      party: "eido",
    })
    expect(party).toEqual({ rules, at: at("area:email", { party: "eido" }) })
    expect(fill(rules, at("group:example-nursery"), { blank: "who" })).toEqual({
      rules,
      at: at("area:email"),
    })
  })

  test("naming a topic or a sender draws a rule that starts as things are", () => {
    const rules = accessRules({ lines: [] })
    const next = fill(rules, at("area:email"), {
      blank: "who",
      id: kindChoice("written"),
    })
    expect(next.rules.groups.at(-1)).toEqual(WRITTEN)
    expect(next.rules.lines).toEqual([
      {
        party: "claude",
        thing: "group:email/written",
        see: 45,
        hide: ["numbers", "sensitive", "contact", "amounts"],
      },
    ])
    expect(opensAccess([rules], [next.rules], ["claude"])).toBe(false)
    // eido reads everything, so its rule is about what it may do.
    expect(
      fill(rules, at("area:email", { party: "eido" }), {
        blank: "topic",
        id: "garden",
      }).rules.lines
    ).toEqual([{ party: "eido", thing: "group:email/garden", act: 2 }])
  })

  test("one that is there already opens in its place", () => {
    const rules = rulesWith([{ thing: "group:email/garden", ...LINE }])
    expect(
      fill(rules, at("area:email"), { blank: "topic", id: "garden" })
    ).toEqual({ rules, at: at("group:email/garden") })
  })

  test("every area at once is a rule of its own", () => {
    const next = fill(rulesWith(), at("group:example-nursery"), {
      blank: "area",
    })
    expect(next.rules.lines).toMatchObject([
      { thing: "group:example-nursery", see: 45 },
    ])
  })

  test("a kind of sender no rule names any more goes", () => {
    const rules = accessRules({
      groups: [ROWAN, WRITTEN],
      lines: [{ party: "claude", thing: "group:email/written", ...LINE }],
    })
    const next = fill(rules, at("group:email/written"), {
      blank: "who",
      id: "rowan-hale",
    })
    expect(next.rules.groups).toEqual([ROWAN])
    const both = {
      ...rules,
      lines: [...rules.lines, { ...rules.lines[0]!, party: "eido" }],
    }
    expect(
      fill(both, at("group:email/written"), { blank: "who", id: "rowan-hale" })
        .rules.groups
    ).toEqual([ROWAN, WRITTEN])
  })

  test("a topic that is not looked for there takes the area out of the rule", () => {
    const rules = rulesWith([{ thing: "group:money/written", ...LINE }])
    expect(
      fill(rules, at("group:money/written", { area: "money" }), {
        blank: "topic",
        id: "garden",
      }).at
    ).toMatchObject({ thing: "group:garden+written", area: "email" })
  })

  test("the 301st group does not go in", () => {
    const full = accessRules({
      groups: Array.from({ length: 300 }, (_, n) => ({
        ...ROWAN,
        id: `p-${String(n)}`,
      })),
      lines: [],
    })
    const pick = { blank: "who", id: kindChoice("new") } as const
    expect(fillBlank(full, at("area:email"), pick)).toBeUndefined()
    expect(
      fillBlank(full, at("area:email"), { blank: "who", id: "gone" })
    ).toBeUndefined()
  })

  test("one item stays that item, for whoever it is for", () => {
    const rules = rulesWith([{ thing: "item:docs:d-1", ...LINE }])
    const shown = at("item:docs:d-1", { area: "docs" })
    expect(fill(rules, shown, { blank: "area" }).rules).toBe(rules)
    expect(
      fill(rules, shown, { blank: "party", party: "eido" }).rules.lines
    ).toEqual([{ party: "eido", thing: "item:docs:d-1", act: 0 }])
    expect(say(rules, shown)).toBe(
      "Claude gets every word of documents, for this one item only, with account and other numbers hidden."
    )
  })

  test("how much, what is hidden and what it may do are the dials' own edits", () => {
    const rules = rulesWith()
    const see = fill(rules, at("area:email"), { blank: "see", see: 100 })
    const hide = fill(see.rules, see.at, { blank: "hide", hide: ["people"] })
    const act = fill(hide.rules, hide.at, { blank: "act", act: 0 })
    expect(act.rules.lines).toEqual([
      {
        party: "claude",
        thing: "area:email",
        see: 100,
        hide: ["people"],
        act: 0,
      },
    ])
  })
})

test("looking somewhere else leaves the rule on screen where it is", () => {
  const rules = rulesWith([{ thing: "area:email", see: 100, hide: [] }])
  const placed = placeRule(
    rules,
    at("area:email"),
    { party: "claude", area: "docs", topic: "garden" },
    { moves: false, draws: true }
  )
  expect(placed?.rules.lines).toMatchObject([
    { thing: "area:email", see: 100 },
    // From what Documents gives, not from the rule that was on screen.
    { thing: "group:docs/garden", see: 45 },
  ])
})

test("an offer says what it would open and what there is today, in the sentence's words", () => {
  const today = accessRules({
    dial: 0,
    groups: [],
    lines: [
      { party: "claude", thing: "area:email", see: 0, hide: [], act: 2 },
      { party: "claude", thing: "area:todos", see: 100, hide: ["numbers"] },
    ],
  })
  const words = accessOffers(today, false, ["eido", "claude"]).map(
    (offer) => [offer.id, offerWords(offer)] as const
  )
  expect(words.map(([id]) => id)).toEqual([
    "claude email",
    "claude texts",
    "claude money",
    "claude docs",
    "claude calendar",
    "claude todos",
  ])
  expect(words[0]?.[1]).toEqual({
    would:
      "Claude gets a short summary of email, with account and other numbers, sensitive subjects, contact details and amounts hidden, and asks only when a change matters.",
    today:
      "Today it gets nothing from email, and asks only when a change matters.",
  })
  expect(words[2]?.[1]).toEqual({
    would:
      "Claude gets who, when and the subject of money, with account and other numbers, sensitive subjects, contact details and amounts hidden.",
    today: "Today it gets nothing from money.",
  })
})
