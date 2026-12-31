import { describe, expect, test } from "vitest"
import {
  ACCESS_AREAS,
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
  placeRule,
  actStops,
  seeStops,
  sentenceOf,
  shortSentence,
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
/** Fills a blank. Every rule counts as drawn in this draft, unless `saved` says it is in force. */
function fill(
  rules: GateAccessRules,
  shown: ShownPair,
  filled: Filled,
  saved: GateAccessRules = { ...rules, lines: [] }
) {
  const next = fillBlank(rules, saved, shown, filled)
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
    const away = { ...ROWAN, areas: ["texts" as const] }
    const wide = { ...GARDEN, areas: ["email" as const, "texts" as const] }
    const narrowed = saveGroup(saveGroup(rules, away), wide)
    expect(areasFor({ topic: wide, who: away })).toEqual(["texts"])
    // eido knows nobody in Documents.
    expect(areasFor({ topic: GARDEN, who: ROWAN })).toEqual(["email"])
    expect(placeOf(narrowed, "group:garden+rowan-hale", "email")).toEqual({
      area: "texts",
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
      "Claude gets who, when and the gist of texts about any topic from Example Nursery, with account numbers, sensitive subjects, contact details and amounts hidden, and may change nothing."
    )
  })

  test("what a rule for more than one area leaves out stays as it is now", () => {
    const acts = rulesWith([{ thing: "group:example-nursery", act: 1 }])
    expect(say(acts, at("group:example-nursery"))).toBe(
      "Claude gets as much as usual of email and texts about any topic from Example Nursery, and asks before every change."
    )
    const shut = rulesWith([{ thing: "group:example-nursery", act: 0 }], 0)
    expect(say(shut, at("group:example-nursery"))).toBe(
      "Claude gets as much as usual of email and texts about any topic from Example Nursery, and may change nothing."
    )
    const reads = rulesWith([
      { thing: "group:example-nursery", see: 0, hide: [] },
    ])
    const parts = sentenceOf(reads, at("group:example-nursery"))
    expect(sentenceText(parts)).toBe(
      "Claude gets nothing from email and texts about any topic from Example Nursery, and asks as usual."
    )
    expect(parts.at(-2)).toEqual({
      blank: "act",
      text: "asks as usual",
      empty: true,
    })
  })

  test("in one area it says what is there, whatever half the rule sets", () => {
    const rules = rulesWith([{ thing: "group:email/example-nursery", act: 2 }])
    expect(say(rules, at("group:email/example-nursery"))).toMatch(
      /^Claude gets a short summary of email .* sends to them without asking, and asks for the rest\.$/
    )
  })

  test("the stops of the amount read as the sentence does", () => {
    expect(seeStops("email").map(({ text }) => text)).toEqual([
      "nothing",
      "only a count",
      "only who and when",
      "who, when and the subject",
      "a short summary",
      "a summary",
      "most",
      "every word",
    ])
    expect(seeStops("calendar")[1]?.text).toBe("only a count")
    expect(actStops("claude", "todos", false).map(({ text }) => text)).toEqual([
      "change nothing",
      "asks before every change",
      "changes to-dos without asking, and asks before it changes a reminder",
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
    // The area is a blank of a rule only where the rule could count in others too.
    for (const [blank, thing] of [
      ["who", "group:email/garden+rowan-hale"],
      ["topic", "group:email/garden+rowan-hale"],
      ["area", "group:email/garden"],
      ["area", "group:email/rowan-hale"],
    ] as const) {
      const rules = rulesWith([{ thing, see: 100, hide: [] }])
      const next = fill(rules, at(thing), { blank })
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
      area: "texts",
    })
    expect(area).toEqual({
      rules,
      at: at("group:example-nursery", { area: "texts" }),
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
    ).toEqual({ rules, at: at("group:email/garden"), met: true })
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

  test("a topic that is not looked for there yet is from then on", () => {
    const rules = rulesWith()
    const next = fill(rules, at("area:money", { area: "money" }), {
      blank: "topic",
      id: "garden",
    })
    expect(next.at).toMatchObject({
      thing: "group:money/garden",
      area: "money",
    })
    expect(
      next.rules.groups.find((group) => group.id === "garden")?.areas
    ).toEqual(["email", "money", "docs"])
  })

  test("anything looks for the topic in every area, and its own areas do not", () => {
    const rules = rulesWith([{ thing: "group:email/garden", ...LINE }])
    const areasNow = (next: GateAccessRules) =>
      next.groups.find((group) => group.id === "garden")?.areas
    const wide = fill(rules, at("group:email/garden"), {
      blank: "area",
      lookIn: ACCESS_AREAS,
    })
    expect(areasNow(wide.rules)).toEqual(ACCESS_AREAS)
    expect(say(wide.rules, wide.at)).toMatch(
      /^Claude gets every word of anything/
    )
    const same = fill(rules, at("group:email/garden"), { blank: "area" })
    expect(areasNow(same.rules)).toEqual(["email", "docs"])
    expect(say(same.rules, same.at)).toMatch(
      /^Claude gets every word of email and documents that/
    )
  })

  test("someone eido cannot know there leaves the area out of the rule", () => {
    const rules = rulesWith()
    expect(
      fill(rules, at("area:money", { area: "money" }), {
        blank: "who",
        id: "rowan-hale",
      }).at
    ).toMatchObject({ thing: "group:rowan-hale", area: "email" })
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
    expect(fillBlank(full, full, at("area:email"), pick)).toBeUndefined()
    expect(
      fillBlank(full, full, at("area:email"), { blank: "who", id: "gone" })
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
      "Claude gets every word of documents, for this one item only, with account numbers hidden."
    )
  })

  test("moved from Claude to a model and back, it says only what the new one can be told", () => {
    const reading = { see: 100, hide: ["numbers" as const] }
    const rules = rulesWith([{ thing: "area:email", ...reading, act: 2 }])
    const model = fill(rules, at("area:email"), {
      blank: "party",
      party: "openai",
    })
    expect(model.rules.lines).toEqual([
      { party: "openai", thing: "area:email", ...reading },
    ])
    const sooner = fill(model.rules, model.at, { blank: "when", when: "only" })
    expect(sooner.rules.lines).toEqual([
      { party: "openai", thing: "area:email", ...reading, when: "only" },
    ])
    const other = fill(sooner.rules, sooner.at, {
      blank: "party",
      party: "gemini",
    })
    expect(other.rules.lines).toMatchObject([{ party: "gemini", when: "only" }])
    const back = fill(other.rules, other.at, {
      blank: "party",
      party: "claude",
    })
    expect(back.rules.lines).toEqual([
      { party: "claude", thing: "area:email", ...reading },
    ])
  })

  test("a rule only about what Claude may do says nothing about a model", () => {
    const rules = rulesWith([{ thing: "area:email", act: 0 }])
    expect(
      fill(rules, at("area:email"), { blank: "party", party: "lumo" }).rules
        .lines
    ).toEqual([])
  })

  test("a rule made narrower from the one on screen asks a model as that does", () => {
    const rules: GateAccessRules = {
      ...rulesWith(),
      lines: [{ party: "openai", thing: "area:email", ...LINE, when: "first" }],
    }
    const placed = placeRule(
      rules,
      at("group:garden", { party: "openai" }),
      { party: "openai", area: "email", topic: "garden" },
      { moves: false, draws: true }
    )
    expect(placed?.rules.lines.at(-1)).toMatchObject({
      thing: "group:email/garden",
      when: "first",
    })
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

describe("invariant: a rule in force never moves and never goes", () => {
  const LINE = { see: 100, hide: ["numbers" as const], act: 0 as const }
  const things = [
    "area:email",
    "group:garden",
    "group:email/garden",
    "group:email/garden+rowan-hale",
    "group:rowan-hale",
    "group:email/written",
    "item:email:m-1",
  ]
  const fills: Filled[] = [
    { blank: "party", party: "eido" },
    { blank: "area" },
    { blank: "area", area: "texts" },
    { blank: "area", lookIn: ACCESS_AREAS },
    { blank: "topic" },
    { blank: "topic", id: "garden" },
    { blank: "who" },
    { blank: "who", id: "rowan-hale" },
    { blank: "who", id: "example-nursery" },
    { blank: "who", id: kindChoice("new") },
  ]
  test.each(things)("whatever is put in a blank of %s", (thing) => {
    const saved = rulesWith(things.map((one) => ({ thing: one, ...LINE })))
    for (const filled of fills) {
      const next = fill(saved, at(thing), filled, saved)
      for (const line of saved.lines)
        expect(next.rules.lines, JSON.stringify(filled)).toContainEqual(line)
    }
  })

  test("a topic on an area's rule starts one beside it, from what is on screen", () => {
    const saved = rulesWith([{ thing: "area:email", ...LINE }])
    const next = fill(
      saved,
      at("area:email"),
      { blank: "topic", id: "garden" },
      saved
    )
    expect(next.rules.lines).toEqual([
      ...saved.lines,
      {
        party: "claude",
        thing: "group:email/garden",
        see: 100,
        hide: ["numbers"],
      },
    ])
    // That one is new, so it goes along with its blanks.
    const moved = fill(
      next.rules,
      next.at,
      { blank: "who", id: "rowan-hale" },
      saved
    )
    expect(moved.rules.lines.map(({ thing }) => thing)).toEqual([
      "area:email",
      "group:email/garden+rowan-hale",
    ])
  })

  test("a new rule put where one is in force gives way to it, and says so", () => {
    const saved = rulesWith([{ thing: "group:email/garden", ...LINE, see: 25 }])
    const drafted = rulesWith([
      { thing: "group:email/garden", ...LINE, see: 25 },
      { thing: "group:email/rowan-hale", ...LINE },
    ])
    const next = fillBlank(drafted, saved, at("group:email/rowan-hale"), {
      blank: "topic",
      id: "garden",
    })
    expect(next?.at.thing).toBe("group:email/garden+rowan-hale")
    const met = placeRule(
      drafted,
      at("group:email/rowan-hale"),
      { party: "claude", area: "email", topic: "garden" },
      { moves: true, draws: true }
    )
    expect(met).toMatchObject({
      met: true,
      at: { thing: "group:email/garden" },
    })
    expect(met?.rules.lines).toEqual(saved.lines)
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

test("in a card a blank that means any is left out, and what is filled in stays", () => {
  const short = (thing: string, hidden: Partial<GateAccessLine>) => {
    const rules = rulesWith([{ thing, see: 100, act: 1, ...hidden }])
    return sentenceText(
      shortSentence(sentenceOf(rules, at(thing)), hidden.hide?.length ?? 0)
    )
  }
  expect(short("area:email", { hide: ["numbers", "amounts"] })).toBe(
    "Claude gets every word of email, with account numbers and amounts hidden, and asks before every change."
  )
  expect(
    short("group:garden", { hide: ["numbers", "amounts", "contact"] })
  ).toBe(
    "Claude gets every word of email and documents that looks to be about Garden, with 3 kinds of detail hidden, and asks before every change."
  )
})
