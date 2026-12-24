import { describe, expect, test } from "vitest"
import { decide, type GateAccessRules } from "@eido/schemas"
import { adviceFor } from "../lib/access/advice"
import {
  actLimit,
  areasOf,
  beyondDial,
  changesOf,
  changeWords,
  closePair,
  decidedBy,
  drawLine,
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
  shownExtras,
  sourceWords,
  toggleArea,
  withSuggestion,
} from "../lib/access/draft"
import { nextDraft, startDraft } from "../lib/access/state"
import {
  accessRules,
  accessView,
  BOATS,
  NEW,
  ROWAN,
  suggestion,
  WRITTEN,
  YARD,
} from "./fixtures/access"

const EMAIL = { thing: "area:email", party: "claude" }
const ON_BOATS = { thing: "group:boats", party: "claude" }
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

  test("drawing a line from nothing gives who and when, with all else hidden", () => {
    const drawn = drawLine(bare(0), EMAIL, "email")
    expect(lineOf(drawn, EMAIL)).toEqual({
      ...EMAIL,
      see: 15,
      hide: ["numbers", "sensitive", "contact", "amounts", "people", "when"],
    })
    // One that is open already is left as it is.
    expect(drawLine(bare(3), EMAIL, "email")).toEqual(bare(3))
  })

  test("a suggested line goes in place of the one there, but not for a group that is gone", () => {
    expect(
      withSuggestion(
        bare(),
        suggestion({}, { see: 45, hide: ["numbers"], act: 2 }).line
      )?.lines
    ).toEqual([{ ...EMAIL, see: 45, hide: ["numbers"], act: 2 }])
    expect(
      withSuggestion(bare(), { ...ON_BOATS, thing: "group:gone", act: 0 })
    ).toBeUndefined()
  })
})

describe("what a party may do", () => {
  test("invariant: a topic can hold steps back and never lets one go", () => {
    // Balanced lets Claude ask in email; the topic's most is that, whatever is set on it.
    expect(actLimit(accessRules(), ON_BOATS, "email")).toBe(1)
    const raised = setAct(accessRules(), ON_BOATS, 2, "email")
    expect(raised).toEqual(accessRules())
    expect(
      decide(
        [setAct(accessRules(), ON_BOATS, 0, "email")],
        { area: "email", groups: [{ id: "boats", sure: 100 }] },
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
  test("a topic counts where it says, a person everywhere until narrowed", () => {
    expect(areasOf(BOATS)).toEqual(["email", "docs"])
    expect(areasOf(ROWAN)).toHaveLength(7)
    expect(areasOf({ ...ROWAN, areas: ["texts"] })).toEqual(["texts"])
  })

  test("switching areas: a person in all of them names none, and the last one stays", () => {
    const six = toggleArea(bare(), ROWAN, "money")
    const [narrowed] = six.groups
    expect(narrowed?.areas).toEqual([
      "email",
      "texts",
      "docs",
      "calendar",
      "todos",
      "memories",
    ])
    expect(
      narrowed && toggleArea(six, narrowed, "money").groups[0]?.areas
    ).toEqual([])
    const one = { ...BOATS, areas: ["email" as const] }
    const only = saveGroup(bare(), one)
    expect(toggleArea(only, one, "email")).toBe(only)
  })

  test("removing a group takes its lines with it, also those it shares", () => {
    const lines = [
      ...accessRules().lines,
      { ...EMAIL, thing: "group:email/boats+rowan-hale", act: 0 as const },
    ]
    const left = removeGroup(accessRules({ lines }), "boats")
    expect(left.groups).toEqual([ROWAN, YARD])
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
    expect(placeOf(bare(), "group:boats", "docs").area).toBe("docs")
    expect(placeOf(bare(), "group:boats", "money").area).toBe("email")
  })

  test("what decided it is said by name", () => {
    expect(sourceWords(bare(), "dial", "area:email")).toBeNull()
    expect(sourceWords(bare(), "area:email", "group:boats")).toBe("From Email")
    expect(sourceWords(bare(), "group:boats", "group:boats")).toBe("Set here")
    expect(
      decidedBy(bare(), { readFrom: "group:boats", actFrom: "dial" }, true)
    ).toBe("Boats sets reading, the main dial sets acting.")
    expect(decidedBy(bare(), { readFrom: "dial", actFrom: "dial" }, true)).toBe(
      "The main dial decides this."
    )
  })

  test("eido shows only what it may do, and a party nobody listed is one outside", () => {
    const rules = accessRules({ lines: [{ ...EMAIL, party: "other", act: 1 }] })
    const [eido, claude, other] = partiesOf(rules)
    expect(other).toEqual({
      id: "other",
      name: "other",
      zone: "outside",
      reads: true,
    })
    const place = { area: "todos", groups: [] } as const
    expect(eido && levelText(eido, levelAt(rules, place, "eido"))).toBe(
      "Asks when it matters"
    )
    expect(claude && levelText(claude, levelAt(rules, place, "claude"))).toBe(
      "Every word · asks if it matters"
    )
  })
})

describe("what a change comes to", () => {
  test("it names the dial, who gets more and who gets less", () => {
    const next = closePair({ ...bare(4) }, { ...EMAIL }, true)
    const changes = changesOf(bare(3), next)
    expect(changeWords(bare(3), next, changes)).toEqual([
      "Balanced → Open.",
      "More for Claude in 4 places.",
      "Less for Claude in Email.",
    ])
  })

  test("a removed group is still named, and a change nobody feels says so", () => {
    const saved = accessRules()
    const without = removeGroup(saved, "boats")
    expect(changeWords(saved, without, changesOf(saved, without))).toEqual([
      "Less for Claude in Boats.",
    ])
    const added = saveGroup(saved, { ...ROWAN, id: "new", name: "New" })
    expect(changeWords(saved, added, changesOf(saved, added))).toEqual([
      "Nothing changes for anyone.",
    ])
  })

  test("invariant: opening takes the passkey, closing never does", () => {
    const view = accessView()
    const strength = (next: GateAccessRules) =>
      saveStrength(view, changesOf(view.rules, next))
    expect(strength(accessRules({ dial: 4 }))).toBe("passkey")
    expect(strength(accessRules({ dial: 2 }))).toBe("tap")
    expect(strength(closePair(accessRules(), ON_BOATS, true))).toBe("tap")
    // One thing opened among many closed is still an opening.
    expect(
      strength(setAct(accessRules({ dial: 0, lines: [] }), EMAIL, 2, "email"))
    ).toBe("passkey")
  })

  test("rules nobody could verify are signed, even to close them", () => {
    expect(saveStrength({ verified: false }, [])).toBe("passkey")
  })

  test("only lines that go further than the dial are listed beside it", () => {
    const rules = accessRules({
      lines: [
        { party: "claude", thing: "group:boats", see: 100, hide: ["numbers"] },
        { party: "claude", thing: "area:texts", see: 0, hide: [] },
        { party: "claude", thing: "group:rowan-hale", act: 2 },
      ],
    })
    expect(beyondDial(rules).map((pair) => pair.thing)).toEqual([
      "group:boats",
      "group:rowan-hale",
    ])
  })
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
    [
      "text that cannot be taken back",
      "area:email",
      "claude",
      45,
      "Hiding works well, not perfectly. What it has read can’t be taken back.",
    ],
    [
      "what the owner said about themselves, however little of it",
      "area:memories",
      "claude",
      5,
      "eido keeps these to itself unless you open them. What has been read can’t be taken back. It’s your choice.",
    ],
    ["memories closed again", "area:memories", "claude", 0, undefined],
    ["eido's own memories", "area:memories", "eido", 100, undefined],
    ["a sender that only takes away", "group:new", "claude", 45, undefined],
  ])("%s", (_, thing, party, see, text) => {
    const rules = saveGroup(bare(), NEW)
    expect(adviceFor(rules, { thing, party }, { see })).toBe(text)
  })

  test.each(["money", "texts", "memories"] as const)(
    "a guess that opens %s is not recommended, at any depth or from anyone",
    (area) => {
      const rules = saveGroup(saveGroup(bare(), WRITTEN), {
        ...BOATS,
        areas: [area],
      })
      for (const thing of ["group:boats", `group:${area}/boats+written`])
        expect(
          adviceFor(rules, { thing, party: "claude" }, { see: 15 })
        ).toMatch(/^Not recommended in Money, Texts or Memories/)
    }
  )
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
