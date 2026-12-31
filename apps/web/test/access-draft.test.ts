import { describe, expect, test } from "vitest"
import {
  ACCESS_AREAS,
  ACCESS_WHENS,
  accessRulesProblem,
  decide,
  groupAreas,
  opensAccess,
  validateGateAccessRules,
  type AccessArea,
  type AccessWhen,
  type GateAccessGroup,
  type GateAccessRules,
} from "@eido/schemas"
import { adviceFor } from "../lib/access/advice"
import {
  actLimit,
  besideDial,
  changesOf,
  closePair,
  decidedBy,
  hidesBoth,
  levelAt,
  levelText,
  lineOf,
  nameOf,
  partiesOf,
  placeOf,
  removeGroup,
  resetPart,
  saveGroup,
  saveStrength,
  setAct,
  setReading,
  setSee,
  setWhen,
  shownExtras,
  shownParties,
  sourceWords,
  stillGives,
  stopArea,
  toggleArea,
  whenLimit,
  withSuggestion,
} from "../lib/access/draft"
import { nextDraft, startDraft } from "../lib/access/state"
import {
  accessRules,
  accessView,
  GARDEN,
  NEW,
  ROWAN,
  suggestion,
  WRITTEN,
  NURSERY,
} from "./fixtures/access"

const EMAIL = { thing: "area:email", party: "claude" }
const ON_GARDEN = { thing: "group:garden", party: "claude" }
const bare = (dial = 3): GateAccessRules => accessRules({ dial, lines: [] })

describe("lines", () => {
  test("a reading keeps the line's own act, and lists what is hidden in one order", () => {
    const acts = accessRules({ lines: [{ ...EMAIL, act: 0 }] })
    expect(
      setReading(acts, EMAIL, { see: 60, hide: ["people", "numbers"] }, "email")
        .lines
    ).toEqual([{ ...EMAIL, see: 60, hide: ["numbers", "people"], act: 0 }])
  })

  test("resetting one half leaves the other, and an empty line goes", () => {
    const rules = accessRules({
      lines: [{ ...EMAIL, see: 60, hide: [], act: 0 }],
    })
    const reading = resetPart(rules, EMAIL, "reading")
    expect(reading.lines).toEqual([{ ...EMAIL, act: 0 }])
    expect(resetPart(reading, EMAIL, "act").lines).toEqual([])
    expect(resetPart(rules, EMAIL, "act").lines).toEqual([
      { ...EMAIL, see: 60, hide: [] },
    ])
  })

  test("closing a pair stops reading and acting, over every wider setting", () => {
    const closed = closePair(bare(5), EMAIL, true)
    expect(
      decide([closed], { area: "email", groups: [] }, "claude")
    ).toMatchObject({ see: 0, act: 0 })
    // eido reads what the owner connected, so only what it may do is closed.
    expect(
      lineOf(closePair(bare(), { ...EMAIL, party: "eido" }, false), {
        ...EMAIL,
        party: "eido",
      })
    ).toEqual({ thing: "area:email", party: "eido", act: 0 })
  })

  test("what opens from nothing or a count comes with names and dates, and the rest hidden", () => {
    const opened = setSee(bare(0), EMAIL, 15, "email")
    expect(lineOf(opened, EMAIL)).toEqual({
      ...EMAIL,
      see: 15,
      hide: ["numbers", "sensitive", "contact", "amounts"],
    })
    expect(hidesBoth({ see: 15, hide: ["people", "when"] })).toBe(true)
    expect(hidesBoth({ see: 15, hide: ["people"] })).toBe(false)
    // With more than that, something still gets through.
    expect(hidesBoth({ see: 25, hide: ["people", "when"] })).toBe(false)
  })

  test("what the owner hid of something that is open stays hidden", () => {
    const hidden = setReading(
      bare(),
      EMAIL,
      { see: 45, hide: ["people", "when"] },
      "email"
    )
    expect(lineOf(setSee(hidden, EMAIL, 100, "email"), EMAIL)).toEqual({
      ...EMAIL,
      see: 100,
      hide: ["people", "when"],
    })
  })

  test("names the owner hid stay hidden when the bar goes down to nothing and up again", () => {
    const hidden = setReading(
      bare(),
      EMAIL,
      { see: 45, hide: ["numbers", "people"] },
      "email"
    )
    const down = setSee(hidden, EMAIL, 0, "email")
    expect(
      levelAt(down, placeOf(down, EMAIL.thing, "email"), "claude").see
    ).toBe(0)
    expect(lineOf(setSee(down, EMAIL, 45, "email"), EMAIL)).toEqual({
      ...EMAIL,
      see: 45,
      hide: ["numbers", "people"],
    })
  })

  test("a suggested line goes in place of the one there, but not for a group that is gone", () => {
    expect(
      withSuggestion(
        bare(),
        suggestion({}, { see: 45, hide: ["numbers"], act: 2 }).line
      )?.lines
    ).toEqual([{ ...EMAIL, see: 45, hide: ["numbers"], act: 2 }])
    expect(
      withSuggestion(bare(), { ...ON_GARDEN, thing: "group:gone", act: 0 })
    ).toBeUndefined()
  })
})

describe("what a party may do", () => {
  test("invariant: a topic can hold steps back and never lets one go", () => {
    // Balanced lets Claude ask in email; the topic's most is that, whatever is set on it.
    expect(actLimit(accessRules(), ON_GARDEN, "email")).toBe(1)
    const raised = setAct(accessRules(), ON_GARDEN, 2, "email")
    expect(raised).toEqual(accessRules())
    expect(
      decide(
        [setAct(accessRules(), ON_GARDEN, 0, "email")],
        { area: "email", groups: [{ id: "garden", sure: 100 }] },
        "claude"
      ).act
    ).toBe(0)
  })

  test("it is capped at what eido can do there: Claude changes nothing in Money", () => {
    const money = { thing: "area:money", party: "claude" }
    expect(actLimit(bare(5), money, "money")).toBe(0)
    expect(
      levelAt(bare(), { area: "texts", groups: [] }, "eido")
    ).toMatchObject({ act: 1 })
  })

  test("setting the most it would have anyway leaves no line behind", () => {
    const held = setAct(bare(4), EMAIL, 1, "email")
    expect(held.lines).toEqual([{ ...EMAIL, act: 1 }])
    expect(setAct(held, EMAIL, 2, "email").lines).toEqual([])
    // Balanced alone would only ask, so going further needs the line.
    expect(setAct(bare(3), EMAIL, 2, "email").lines).toEqual([
      { ...EMAIL, act: 2 },
    ])
  })
})

describe("groups", () => {
  test("switching areas: a person in all they can be in names none, and the last one stays", () => {
    const texts = toggleArea(bare(), ROWAN, "email")
    const [narrowed] = texts.groups
    expect(narrowed?.areas).toEqual(["texts"])
    expect(
      narrowed && toggleArea(texts, narrowed, "email").groups[0]?.areas
    ).toEqual([])
    const one = { ...GARDEN, areas: ["email" as const] }
    const only = saveGroup(bare(), one)
    expect(toggleArea(only, one, "email")).toBe(only)
  })

  test("removing a group takes its lines with it, also those it shares", () => {
    const lines = [
      ...accessRules().lines,
      { ...EMAIL, thing: "group:email/garden+rowan-hale", act: 0 as const },
    ]
    const left = removeGroup(accessRules({ lines }), "garden")
    expect(left.groups).toEqual([ROWAN, NURSERY])
    expect(left.lines).toEqual([])
  })

  test("the graph shows the one selected, what changed, then what has a line", () => {
    const groups = Array.from({ length: 300 }, (_, n) => ({
      ...ROWAN,
      id: `person-${String(n)}`,
      name: `Person ${String(n)}`,
    }))
    const line = (n: number) => ({
      party: "claude",
      thing: `group:person-${String(n)}`,
      act: 0 as const,
    })
    const saved = accessRules({ groups, lines: [line(10), line(20), line(30)] })
    const draft = accessRules({
      groups,
      lines: [line(10), line(20), line(30), line(299)],
    })
    expect(shownExtras(saved, draft, "group:person-150", 4)).toEqual({
      shown: [
        "group:person-10",
        "group:person-20",
        "group:person-150",
        "group:person-299",
      ],
      rest: 296,
    })
  })
})

describe("places and names", () => {
  const item = "item:docs:doc-7:v2"
  test("a single item keeps its whole id, and is named without it", () => {
    expect(placeOf(bare(), item, "email")).toEqual({
      area: "docs",
      groups: [],
      item: "doc-7:v2",
    })
    expect(nameOf(bare(), item)).toBe("One item in Documents")
  })

  test("a topic is looked at in an area it counts in", () => {
    expect(placeOf(bare(), "group:garden", "docs").area).toBe("docs")
    expect(placeOf(bare(), "group:garden", "money").area).toBe("email")
  })

  test("what decided it is said by name", () => {
    expect(sourceWords(bare(), "dial", "area:email")).toBeNull()
    expect(sourceWords(bare(), "area:email", "group:garden")).toBe(
      "Set by your Email rule"
    )
    expect(sourceWords(bare(), "group:garden", "group:garden")).toBe("Set here")
    expect(
      decidedBy(bare(), { readFrom: "group:garden", actFrom: "dial" }, true)
    ).toBe(
      "What it gets is set by your Garden rule, what it may do by the main dial."
    )
    expect(decidedBy(bare(), { readFrom: "dial", actFrom: "dial" }, true)).toBe(
      "Set by the main dial."
    )
    expect(
      decidedBy(bare(), { readFrom: "dial", actFrom: "dial" }, false)
    ).toBe("Set by the main dial.")
  })

  test("eido shows only what it may do, and a party nobody listed is one outside", () => {
    const rules = accessRules({ lines: [{ ...EMAIL, party: "other", act: 1 }] })
    const [eido, claude, ...rest] = partiesOf(rules)
    const other = rest.at(-1)
    expect(other).toEqual({
      id: "other",
      name: "other",
      zone: "outside",
      reads: true,
    })
    const place = { area: "todos", groups: [] } as const
    expect(
      eido && levelText(eido, levelAt(rules, place, "eido"), "todos")
    ).toBe("Some without asking")
    expect(
      claude && levelText(claude, levelAt(rules, place, "claude"), "todos")
    ).toBe("Every word · some without asking")
  })
})

describe("a model eido can ask", () => {
  const ON_EMAIL = { thing: "area:email", party: "anthropic" }
  const asked = (when?: AccessWhen, see = 45): GateAccessRules =>
    accessRules({
      lines: [
        {
          ...ON_EMAIL,
          see,
          hide: ["numbers"],
          ...(when === undefined ? {} : { when }),
        },
      ],
    })

  test("invariant: no line opened, closed or changed for one says that it may act, and only such a line says when", () => {
    const drawn = setSee(bare(0), ON_EMAIL, 15, "email")
    expect(lineOf(drawn, ON_EMAIL)).toEqual({
      ...ON_EMAIL,
      see: 15,
      hide: ["numbers", "sensitive", "contact", "amounts"],
    })
    const closed = closePair(asked("first"), ON_EMAIL, true)
    expect(lineOf(closed, ON_EMAIL)).toEqual({
      ...ON_EMAIL,
      see: 0,
      hide: ["numbers", "sensitive", "contact", "amounts", "people", "when"],
    })
    expect(setAct(asked("only"), ON_EMAIL, 2, "email")).toEqual(asked("only"))
    expect(setWhen(bare(), EMAIL, "first", "email")).toEqual(bare())
    const claude = setReading(
      bare(),
      EMAIL,
      { see: 60, hide: [], when: "first" },
      "email"
    )
    for (const rules of [drawn, closed, claude])
      expect(accessRulesProblem(rules)).toBeUndefined()
  })

  test("when it is asked stays through every other change of its line", () => {
    const more = setReading(
      asked("only"),
      ON_EMAIL,
      { see: 80, hide: [] },
      "email"
    )
    expect(lineOf(more, ON_EMAIL)).toEqual({
      ...ON_EMAIL,
      see: 80,
      hide: [],
      when: "only",
    })
    expect(resetPart(asked("only"), ON_EMAIL, "act")).toEqual(asked("only"))
    expect(resetPart(asked("only"), ON_EMAIL, "reading").lines).toEqual([])
  })

  test("the usual choice is written as nothing at all", () => {
    expect(setWhen(asked("first"), ON_EMAIL, "fails", "email")).toEqual(asked())
  })

  test("a closer line starts from when it is asked on screen", () => {
    const pair = { thing: "group:garden", party: "anthropic" }
    const closer = setReading(
      asked("first"),
      pair,
      { see: 30, hide: [] },
      "email"
    )
    expect(lineOf(closer, pair)).toMatchObject({ see: 30, when: "first" })
  })

  test("invariant: a sender anyone can be never has it asked sooner", () => {
    const rules = saveGroup(asked(), NEW)
    const pair = { thing: "group:new", party: "anthropic" }
    expect(whenLimit(rules, pair, "email")).toEqual({
      choices: ["fails"],
      why: "The rest are off. Anyone can be this, so it’s asked no more than your Email rule says.",
    })
    expect(
      lineOf(setWhen(rules, pair, "only", "email"), pair)
    ).not.toHaveProperty("when")
    expect(whenLimit(rules, ON_EMAIL, "email")).toEqual({
      choices: ["fails", "first", "only"],
    })
  })

  test("invariant: for a sender anyone can be, exactly the choices that stay as picked are on", () => {
    const pair = { thing: "group:new", party: "anthropic" }
    const on = { fails: 1, first: 2, only: 3 }
    for (const area of ACCESS_WHENS) {
      const rules = saveGroup(asked(area), NEW)
      const { choices, why } = whenLimit(rules, pair, "email")
      expect(choices).toHaveLength(on[area])
      expect(why === undefined).toBe(area === "only")
      for (const when of ACCESS_WHENS) {
        const next = setWhen(rules, pair, when, "email")
        const { when: now = "fails" } = levelAt(
          next,
          placeOf(next, pair.thing, "email"),
          pair.party
        )
        expect(now === when, `${when} under ${area}`).toBe(
          choices.includes(when)
        )
        // It never opens anything, so no choice there takes the passkey.
        expect(saveStrength({ verified: true, rules }, next)).toBe("tap")
      }
    }
  })

  test("a change of when alone is signed when it is asked more, and a tap when less", () => {
    const comesTo = (from: AccessWhen, to: AccessWhen) =>
      changesOf(asked(from), asked(to)).map((change) =>
        saveStrength({ verified: true, rules: asked(from) }, asked(to), [
          change,
        ])
      )
    expect(comesTo("fails", "first")).toEqual(["passkey"])
    // In place of the Mac it is asked every time. Before it, a chat that goes on stays on the Mac.
    expect(comesTo("first", "only")).toEqual(["passkey"])
    expect(comesTo("fails", "only")).toEqual(["passkey"])
    expect(comesTo("only", "first")).toEqual(["tap"])
    expect(comesTo("first", "fails")).toEqual(["tap"])
    expect(comesTo("first", "first")).toEqual([])
  })

  test("stopping an area closes every rule of one, says nothing of acting, and ends no one else's to-dos", () => {
    const rules = accessRules({
      lines: [
        { ...ON_EMAIL, see: 45, hide: [], when: "first" },
        { ...ON_GARDEN, ...{ party: "anthropic" }, see: 100, hide: [] },
        { ...EMAIL, see: 45, hide: [], act: 1 },
      ],
    })
    const stopped = stopArea(rules, { party: "anthropic", area: "email" })
    const closed = {
      party: "anthropic",
      see: 0,
      hide: ["numbers", "sensitive", "contact", "amounts", "people", "when"],
    }
    expect(stopped.lines).toEqual([
      { ...closed, thing: "area:email" },
      { party: "anthropic", thing: "group:garden", see: 100, hide: [] },
      { ...EMAIL, see: 45, hide: [], act: 1 },
      { ...closed, thing: "group:email/garden" },
    ])
    expect(accessRulesProblem(stopped)).toBeUndefined()
    // It changes nothing anyway, so a stop to its changes is no change of the rules.
    const todos = { party: "anthropic", area: "todos" as const }
    expect(
      stopArea(rules, todos, { what: "changes", carried: true })
    ).toMatchObject({ lines: rules.lines })
    expect(stopArea(rules, todos, { carried: true })).not.toHaveProperty(
      "linesOnly"
    )
  })

  test("has a column once something names it, opens to it or picks it", () => {
    const drawn = (layers: GateAccessRules[], selected = "claude"): string[] =>
      shownParties(partiesOf(...layers), layers, selected).map(({ id }) => id)
    expect(drawn([bare()])).toEqual(["eido", "claude"])
    expect(drawn([bare()], "gemini")).toEqual(["eido", "claude", "gemini"])
    // Closed in the draft and open in what is in force, or the other way round.
    expect(drawn([asked(), bare()])).toContain("anthropic")
    expect(drawn([bare(), asked("fails", 0)])).toContain("anthropic")
    const widest = { ...bare(5), edition: 2 }
    expect(drawn([widest])).toEqual(["eido", "claude", "apple"])
  })
})

describe("what a change comes to", () => {
  test("invariant: opening takes the passkey, closing never does", () => {
    const view = accessView()
    const strength = (next: GateAccessRules) => saveStrength(view, next)
    expect(strength(accessRules({ dial: 4 }))).toBe("passkey")
    expect(strength(accessRules({ dial: 2 }))).toBe("tap")
    expect(strength(closePair(accessRules(), ON_GARDEN, true))).toBe("tap")
    // One thing opened among many closed is still an opening.
    expect(
      strength(setAct(accessRules({ dial: 0, lines: [] }), EMAIL, 2, "email"))
    ).toBe("passkey")
  })

  test("rules nobody could verify are signed, even to close them", () => {
    const view = accessView({ verified: false })
    expect(saveStrength(view, view.rules)).toBe("passkey")
  })

  test("a change of who or what a group in force stands for takes the passkey", () => {
    const view = accessView()
    const strength = (group: GateAccessGroup) =>
      saveStrength(view, saveGroup(view.rules, group))
    expect(strength(ROWAN)).toBe("tap")
    expect(strength({ ...ROWAN, match: ["other@example.com"] })).toBe("passkey")
    expect(strength({ ...GARDEN, about: "sheds" })).toBe("passkey")
    // Someone new changes no rule in force.
    expect(strength({ ...ROWAN, id: "kai", name: "Kai Mercer" })).toBe("tap")
  })

  test("the rules beside the dial are told apart: held back, and going further", () => {
    const rules = accessRules({
      lines: [
        { party: "claude", thing: "group:garden", see: 100, hide: ["numbers"] },
        { party: "claude", thing: "area:texts", see: 0, hide: [] },
        { party: "claude", thing: "group:rowan-hale", act: 2 },
        // Says what the dial says.
        { party: "claude", thing: "area:email", act: 1 },
      ],
    })
    const things = (pairs: readonly { thing: string }[]) =>
      pairs.map(({ thing }) => thing)
    expect(things(besideDial(rules).further)).toEqual([
      "group:garden",
      "group:rowan-hale",
    ])
    expect(things(besideDial(rules).held)).toEqual(["area:texts"])
  })
})

describe("stopping an area", () => {
  const gets = (
    rules: GateAccessRules,
    area: AccessArea,
    ids: readonly string[],
    party = "claude"
  ) =>
    decide(
      [rules],
      { area, groups: ids.map((id) => ({ id, sure: 100 })) },
      party
    )

  test("closes every rule that counts there, and none elsewhere", () => {
    const rules = accessRules({
      dial: 5,
      groups: [...accessRules().groups, WRITTEN],
      lines: [
        { ...ON_GARDEN, see: 100, hide: ["numbers"] },
        { ...EMAIL, thing: "group:email/written", see: 100, hide: [], act: 2 },
        { ...EMAIL, thing: "item:email:m-1", see: 100, hide: [] },
      ],
    })
    const stopped = stopArea(rules, { party: "claude", area: "email" })
    expect(gets(stopped, "email", [])).toMatchObject({ see: 0, act: 0 })
    for (const ids of [["garden"], ["written"], ["garden", "written"]])
      expect(gets(stopped, "email", ids)).toMatchObject({ see: 0, act: 0 })
    expect(
      decide([stopped], { area: "email", groups: [], item: "m-1" }, "claude")
    ).toMatchObject({ see: 0, act: 0 })
    // Garden goes on in Documents, by its own rule.
    expect(gets(stopped, "docs", ["garden"])).toMatchObject({ see: 100 })
    expect(stopped.linesOnly).toBeUndefined()
  })

  test("to-do changes from an earlier setting end with it", () => {
    const todos = { party: "claude", area: "todos" } as const
    expect(stopArea(bare(), todos, { carried: true }).linesOnly).toBe(true)
    expect(
      stopArea(bare(), { ...todos, area: "email" }, { carried: true }).linesOnly
    ).toBeUndefined()
  })

  test("only its changes can be stopped, and what it reads stays", () => {
    const rules = accessRules({
      lines: [
        { ...EMAIL, see: 60, hide: ["numbers"], act: 2 },
        { ...EMAIL, thing: "group:rowan-hale", act: 2 },
      ],
    })
    const stopped = stopArea(
      rules,
      { party: "claude", area: "email" },
      { what: "changes" }
    )
    expect(gets(stopped, "email", ["rowan-hale"])).toMatchObject({
      see: 60,
      act: 0,
    })
    expect(gets(stopped, "email", [])).toMatchObject({ see: 60, act: 0 })
    // eido reads what the owner connected, so there is nothing else to stop.
    expect(
      lineOf(stopArea(bare(), { party: "eido", area: "email" }), {
        ...EMAIL,
        party: "eido",
      })
    ).toEqual({ ...EMAIL, party: "eido", act: 0 })
  })

  test("invariant: it opens nothing, whatever the rules are, and leaves nothing", () => {
    // A small fixed generator (mulberry32), the same on every run.
    let seed = 7
    const next = (most: number) => {
      seed = (seed + 0x6d_2b_79_f5) | 0
      let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)
      return ((mixed ^ (mixed >>> 14)) >>> 0) % most
    }
    const things = [
      ...ACCESS_AREAS.map((area) => `area:${area}`),
      "group:garden",
      "group:email/garden",
      "group:docs/garden",
      "group:rowan-hale",
      "group:texts/rowan-hale",
      "group:written",
      "group:new",
      "group:garden+written",
      "group:email/garden+rowan-hale",
      "item:email:m-1",
    ]
    const groups = [ROWAN, GARDEN, WRITTEN, NEW]
    const mixes = ACCESS_AREAS.map((area) => ({
      area,
      mixed: [
        [],
        ...groups
          .filter((group) => groupAreas(group).includes(area))
          .flatMap(({ id }) => [[id], [id, "garden"]]),
      ],
    }))
    for (let run = 0; run < 60; run += 1) {
      const lines = things
        .filter(() => next(2) === 0)
        .map((thing) => ({
          party: "claude",
          thing,
          see: next(101),
          hide: next(2) === 0 ? (["numbers"] as const).slice() : [],
          act: next(3) as 0 | 1 | 2,
        }))
      const rules = accessRules({ dial: next(6), groups, lines })
      for (const { area, mixed } of mixes) {
        const stopped = stopArea(rules, { party: "claude", area })
        expect(validateGateAccessRules(stopped).ok).toBe(true)
        expect(
          opensAccess([rules], [stopped], ["eido", "claude"]),
          `${area} ${JSON.stringify(rules)}`
        ).toBe(false)
        const left = mixed.filter((ids) => {
          const { see, act } = gets(stopped, area, ids)
          return see > 0 || act > 0
        })
        expect(left, `${area} ${JSON.stringify(rules)}`).toEqual([])
      }
    }
    // Three hundred sets of rules, each read for every area.
  }, 30_000)
})

describe("what a party still gets when a rule is closed", () => {
  const line = (thing: string, over: Record<string, unknown> = {}) => ({
    party: "claude",
    thing,
    see: 100,
    hide: [],
    ...over,
  })
  const rules = accessRules({
    groups: [...accessRules().groups, WRITTEN, NEW],
    lines: [
      line("group:garden"),
      line("group:docs/garden"),
      line("group:garden+written"),
      line("group:rowan-hale"),
      line("group:new"),
      line("group:example-nursery", { see: 0 }),
      { ...line("group:email/written"), party: "eido" },
    ],
  })
  const still = (thing: string) =>
    stillGives(rules, { thing, party: "claude" }).map(
      ({ pair, areas }) => `${pair.thing} ${areas.join("+")}`
    )

  test.each([
    // A kind anybody can be never gives, and a rule at nothing gives nothing.
    [
      "area:email",
      [
        "group:garden email",
        "group:garden+written email",
        "group:rowan-hale email",
      ],
    ],
    // The one that names Documents speaks for it there, and says the same.
    ["area:docs", ["group:garden docs", "group:docs/garden docs"]],
    [
      "group:email/garden",
      [
        "group:garden email+docs",
        "group:docs/garden docs",
        "group:garden+written email",
      ],
    ],
    ["group:rowan-hale", []],
    ["item:email:m-1", []],
    ["group:gone", []],
  ])("%s", (thing, left) => {
    expect(still(thing)).toEqual(left)
  })
})

test("a rule closed in one area still gives only where it is not", () => {
  const line = { party: "claude", see: 100, hide: [] }
  const rules = accessRules({
    lines: [
      { ...line, thing: "group:garden" },
      { ...line, thing: "group:email/garden", see: 0, act: 0 },
      { ...line, thing: "area:email", see: 0, act: 0 },
    ],
  })
  const still = (thing: string) => stillGives(rules, { thing, party: "claude" })
  expect(still("group:email/garden")).toEqual([
    { pair: ON_GARDEN, areas: ["docs"] },
  ])
  // And an area that is stopped as a whole has nothing left.
  expect(still("area:email")).toEqual([])
})

describe("advice", () => {
  test.each([
    ["nothing gets through", "area:email", "claude", 0, undefined],
    ["only who and when", "area:email", "claude", 15, undefined],
    ["eido itself", "area:texts", "eido", 100, undefined],
    [
      "other people's words",
      "area:texts",
      "claude",
      45,
      "These are other people’s words too. It’s your choice.",
    ],
    // That it leaves the Mac is said beside the passkey.
    ["a summary of mail", "area:email", "claude", 45, undefined],
    [
      "what the owner said about themselves, however little of it",
      "area:memories",
      "claude",
      5,
      "eido keeps these to itself unless you open them. It’s your choice.",
    ],
    ["memories closed again", "area:memories", "claude", 0, undefined],
    ["eido's own memories", "area:memories", "eido", 100, undefined],
    ["a sender that only takes away", "group:new", "claude", 45, undefined],
    [
      "a model eido can ask, as for anyone outside",
      "area:docs",
      "openai",
      100,
      undefined,
    ],
    [
      "other people's words, for such a model",
      "area:texts",
      "openai",
      45,
      "These are other people’s words too. It’s your choice.",
    ],
    [
      "Apple's model, which may be on the Mac and may not",
      "area:texts",
      "apple",
      45,
      "These are other people’s words too. It’s your choice.",
    ],
  ])("%s", (_, thing, party, see, text) => {
    const rules = saveGroup(bare(), NEW)
    expect(adviceFor(rules, { thing, party }, { see })).toBe(text)
  })

  test("a guess that opens Money or Memories is not recommended, at any depth or from anyone", () => {
    for (const area of ["money", "memories"] as const) {
      const rules = saveGroup(saveGroup(bare(), WRITTEN), {
        ...GARDEN,
        areas: [area, "texts"],
      })
      for (const thing of ["group:garden", "group:texts/garden+written"])
        expect(
          adviceFor(rules, { thing, party: "claude" }, { see: 15 })
        ).toMatch(/^Not recommended/)
    }
  })
})

describe("steps to undo", () => {
  const start = startDraft(accessView())
  test("one drag is one step, and letting go ends it", () => {
    let state = start
    for (const dial of [2, 1, 0])
      state = nextDraft(state, {
        type: "edit",
        rules: accessRules({ dial }),
        hold: "dial",
      })
    expect(state.past).toHaveLength(1)
    state = nextDraft(state, { type: "release" })
    state = nextDraft(state, {
      type: "edit",
      rules: accessRules({ dial: 1 }),
      hold: "dial",
    })
    expect(state.past.map((rules) => rules.dial)).toEqual([3, 0])
    state = nextDraft(state, { type: "undo" })
    expect(state.draft.dial).toBe(0)
    state = nextDraft(nextDraft(state, { type: "undo" }), { type: "undo" })
    expect(state.draft).toEqual(accessRules())
  })

  test("discarding can be undone", () => {
    const edited = nextDraft(start, { type: "edit", rules: bare(5) })
    const dropped = nextDraft(edited, { type: "discard" })
    expect(dropped.draft).toEqual(accessRules())
    expect(nextDraft(dropped, { type: "undo" }).draft).toEqual(bare(5))
  })

  test("rules changed elsewhere keep the draft, saved ones replace it", () => {
    const edited = nextDraft(start, { type: "edit", rules: bare(5) })
    const view = accessView({ rules: bare(1), hash: "c".repeat(64) })
    expect(
      nextDraft(edited, { type: "adopt", view, keep: true })
    ).toMatchObject({ view, draft: bare(5) })
    expect(nextDraft(edited, { type: "adopt", view, keep: false })).toEqual({
      view,
      draft: bare(1),
      past: [],
    })
  })
})
