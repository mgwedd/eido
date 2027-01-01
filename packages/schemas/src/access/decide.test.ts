import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import type {
  GateAccessGroup,
  GateAccessLine,
  GateAccessRules,
} from "../generated/types"
import { validateGateAccessRules } from "../generated/validators"
import {
  accessChanges,
  accessRulesProblem,
  conversationThing,
  decide,
  groupAreas,
  heldTo,
  itemLines,
  noWider,
  opensAccess,
  widest,
} from "./decide"
import type { AccessPlace } from "./decide"
import {
  ACCESS_AREAS,
  ACCESS_DIAL,
  ACCESS_EDITIONS,
  ACCESS_HIDES,
  dialLevel,
  LATEST_EDITION,
  MODEL_PARTIES,
  mostAct,
} from "./model"
import { isListed, namesShown } from "./people"
import type { KnownPerson } from "./people"

const garden = {
  id: "garden",
  kind: "topic" as const,
  name: "Garden",
  match: [],
  about: "the community garden",
  areas: ["email", "docs"],
} satisfies GateAccessGroup
const greenhouse = {
  id: "greenhouse",
  kind: "company" as const,
  name: "Greenhouse Supply",
  match: ["greenhouse.example"],
  about: "",
  areas: [],
}
const kai = { ...greenhouse, id: "kai", kind: "person" as const, name: "Kai" }

const known = {
  ...greenhouse,
  id: "known",
  kind: "sender" as const,
  name: "Any business",
  match: ["written-business"],
}
const strangers = { ...known, id: "strangers", match: ["new"] }

const rules = (lines: GateAccessLine[], dial = 3): GateAccessRules => ({
  edition: 1,
  dial,
  groups: [
    { ...garden, areas: [...garden.areas] },
    greenhouse,
    kai,
    known,
    strangers,
  ],
  lines,
})
const line = (
  thing: string,
  rest: Partial<GateAccessLine>,
  party = "claude"
): GateAccessLine => ({ party, thing, ...rest })
const at = (
  groups: [string, number][] = [],
  area: AccessPlace["area"] = "email",
  item?: string
): AccessPlace => ({
  area,
  groups: groups.map(([id, sure]) => ({ id, sure })),
  ...(item === undefined ? {} : { item }),
})
const levelOf = (one: ReturnType<typeof decide>) => ({
  see: one.see,
  hide: one.hide,
  act: one.act,
})

describe("decide: the closest line wins", () => {
  const drawn = rules([
    line("area:email", { see: 25, hide: ["amounts"] }),
    line("group:greenhouse", { see: 100, hide: [], act: 2 }),
    line("item:email:m1", { see: 0, hide: [] }),
  ])

  it("starts from the main dial where nothing is drawn", () => {
    expect(decide([rules([])], at([], "calendar"), "claude")).toEqual({
      see: 80,
      hide: ["numbers", "sensitive"],
      act: 1,
      readFrom: "dial",
      actFrom: "dial",
    })
  })

  it("takes the area's line over the dial, and leaves what the line does not set", () => {
    expect(decide([drawn], at(), "claude")).toEqual({
      see: 25,
      hide: ["amounts"],
      act: 1,
      readFrom: "area:email",
      actFrom: "dial",
    })
  })

  it("takes a company's line over the area's", () => {
    expect(decide([drawn], at([["greenhouse", 100]]), "claude")).toMatchObject({
      see: 100,
      act: 2,
      readFrom: "group:greenhouse",
      actFrom: "group:greenhouse",
    })
  })

  it("takes one item's line over the company's", () => {
    expect(
      decide([drawn], at([["greenhouse", 100]], "email", "m1"), "claude")
    ).toMatchObject({ see: 0, act: 2, readFrom: "item:email:m1" })
  })

  it("gives the more private of two lines that are equally close, half by half", () => {
    const both = rules([
      line("group:greenhouse", { see: 100, hide: ["amounts"], act: 2 }),
      line("group:kai", { see: 45, hide: ["people"], act: 1 }),
    ])
    expect(
      levelOf(
        decide(
          [both],
          at([
            ["greenhouse", 100],
            ["kai", 100],
          ]),
          "claude"
        )
      )
    ).toEqual({ see: 45, hide: ["amounts", "people"], act: 1 })
  })

  it("counts a company that names areas only there, and one that names none in email and texts", () => {
    const drawn = rules([line("group:greenhouse", { act: 2 })], 0)
    const mail = {
      ...drawn,
      groups: drawn.groups.map((group) =>
        group.id === "greenhouse"
          ? { ...group, areas: ["email" as const] }
          : group
      ),
    }
    const act = (one: GateAccessRules, area: "email" | "texts") =>
      decide(
        [one],
        { area, groups: [{ id: "greenhouse", sure: 100 }] },
        "claude"
      ).act
    expect([act(drawn, "email"), act(drawn, "texts")]).toEqual([2, 2])
    expect([act(mail, "email"), act(mail, "texts")]).toEqual([2, 0])
    expect(opensAccess([mail], [drawn], ["claude"])).toBe(true)
    expect(opensAccess([drawn], [mail], ["claude"])).toBe(false)
  })

  it("gives a part of an item no more than the item or itself", () => {
    const drawn = (own: number, whole: number) =>
      decide(
        [
          rules([
            line("area:email", { see: 45, hide: [] }),
            line("item:email:a1", { see: own, hide: [], act: 2 }),
            line("item:email:m1", { see: whole, hide: ["amounts"], act: 1 }),
          ]),
        ],
        { area: "email", groups: [], item: "a1", partOf: "m1" },
        "claude"
      )
    expect(drawn(100, 5)).toMatchObject({
      see: 5,
      hide: ["amounts"],
      act: 1,
      readFrom: "item:email:m1",
      actFrom: "item:email:m1",
    })
    expect(drawn(0, 100)).toMatchObject({ see: 0, readFrom: "item:email:a1" })
    // A line for either alone is held to what the other gets.
    const one = (thing: string) =>
      decide(
        [
          rules([
            line("area:email", { see: 45, hide: [] }),
            line(thing, { see: 100, hide: [] }),
          ]),
        ],
        { area: "email", groups: [], item: "a1", partOf: "m1" },
        "claude"
      ).see
    expect([one("item:email:a1"), one("item:email:m1")]).toEqual([45, 45])
  })

  describe("of a repeating event", () => {
    const id = (day: number, series = "AB12") =>
      `recurrence:${series}:2026-12-0${String(day)}T15:30:00Z`
    const seen = (drawn: GateAccessRules, item: string) => {
      const { see, hide, act, readFrom } = decide(
        [drawn],
        at([], "calendar", item),
        "claude"
      )
      return { see, hide, act, readFrom }
    }

    it("holds every occurrence to a line for one of them, and no other event", () => {
      const thing = `item:calendar:${id(1)}`
      const drawn = rules([
        line("area:calendar", { see: 100, hide: [], act: 1 }),
        line(thing, { see: 15, hide: ["when"], act: 0 }),
      ])
      const held = { see: 15, hide: ["when"], act: 0, readFrom: thing }
      expect(seen(drawn, id(1))).toEqual(held)
      expect(seen(drawn, id(8))).toEqual(held)
      const open = { see: 100, hide: [], act: 1, readFrom: "area:calendar" }
      expect(seen(drawn, id(8, "AB1"))).toEqual(open)
      expect(seen(drawn, "AB1")).toEqual(open)
    })

    it("holds the event to the same line before and after it repeats", () => {
      const act = (name: string, item: string) =>
        seen(
          rules([
            line("area:calendar", { see: 100, hide: [], act: 1 }),
            line(`item:calendar:${name}`, { see: 0, hide: [], act: 0 }),
          ]),
          item
        )
      const closed = { see: 0, hide: [], act: 0 }
      expect(act("AB12", id(1))).toMatchObject(closed)
      expect(act("AB12", id(8))).toMatchObject(closed)
      expect(act(id(1), "AB12")).toMatchObject(closed)
      expect(act("AB12", id(8, "AB1"))).toMatchObject({ see: 100, act: 1 })
      // Another area may have such an id for something else.
      const todo = rules([
        line("area:todos", { see: 100, hide: [] }),
        line("item:todos:AB12", { see: 0, hide: [] }),
      ])
      expect(decide([todo], at([], "todos", id(1)), "claude").see).toBe(100)
    })

    it("opens only the occurrence a line names, and closes one its own line opens", () => {
      const open = line(`item:calendar:${id(1)}`, { see: 100, hide: [] })
      const area = line("area:calendar", { see: 0, hide: [] })
      const one = rules([area, open])
      expect([seen(one, id(1)).see, seen(one, id(8)).see]).toEqual([100, 0])
      const both = rules([
        area,
        open,
        line(`item:calendar:${id(8)}`, { see: 5, hide: [] }),
      ])
      expect([seen(both, id(1)).see, seen(both, id(8)).see]).toEqual([5, 5])
    })

    it("invariant: calls a change wider that opens another occurrence", () => {
      const next = random(7)
      const things = [
        "area:calendar",
        "group:strangers",
        `item:calendar:${id(1)}`,
        `item:calendar:${id(8)}`,
        "item:calendar:e1",
      ]
      const draw = () =>
        rules(
          things
            .filter(() => next(2) === 0)
            .map((thing) =>
              line(thing, {
                see: [0, 5, 20, 100][next(4)] ?? 0,
                hide: ACCESS_HIDES.filter(() => next(4) === 0),
                act: next(2) === 0 ? 0 : 1,
              })
            ),
          next(6)
        )
      let closed = 0
      for (let run = 0; run < 1_000; run++) {
        const [before, after] = [draw(), draw()]
        const wider = [id(1), id(8), id(5), "e1"].some((item) =>
          [[], [["strangers", 100]] as [string, number][]].some((groups) => {
            const place = at(groups, "calendar", item)
            const was = decide([before], place, "claude")
            const is = decide([after], place, "claude")
            return !noWider(is, was) || is.act > was.act
          })
        )
        const opens = opensAccess([before], [after], ["claude"])
        if (wider && !opens) throw new Error(JSON.stringify({ before, after }))
        if (!opens) closed++
      }
      expect(closed).toBeGreaterThan(20)
    })
  })

  it("gives a party with no line and no place on the dial nothing, at every setting", () => {
    for (const dial of ACCESS_DIAL.keys())
      expect(decide([rules([], dial)], at(), "scout")).toMatchObject({
        see: 0,
        act: 0,
      })
  })

  it("gives nothing when there are no rules at all", () => {
    expect(decide([], at(), "claude")).toMatchObject({ see: 0, act: 0 })
  })
})

describe("decide: a line with several blanks filled", () => {
  const drawn = rules([
    line("group:garden", { see: 20, hide: [] }),
    line("group:known", { see: 45, hide: [] }),
    line("group:garden+known", { see: 100, hide: [] }),
    line("group:kai", { see: 5, hide: [] }),
  ])
  const see = (groups: [string, number][]) =>
    decide([drawn], at(groups), "claude").see

  it("takes a topic from a kind of sender over either alone", () => {
    expect(
      see([
        ["garden", 90],
        ["known", 100],
      ])
    ).toBe(100)
    expect(see([["garden", 90]])).toBe(20)
    expect(see([["known", 100]])).toBe(45)
  })

  it("does not open it on a weak guess at the topic", () => {
    expect(
      see([
        ["garden", 55],
        ["known", 100],
      ])
    ).toBe(20)
  })

  it("takes someone named over the kind of sender they are", () => {
    expect(
      see([
        ["kai", 100],
        ["known", 100],
      ])
    ).toBe(5)
  })

  it("keeps the more private of someone named and a topic from a kind of sender", () => {
    expect(
      see([
        ["kai", 100],
        ["known", 100],
        ["garden", 90],
      ])
    ).toBe(5)
  })

  it("takes a group's line for one area there, and its general one elsewhere", () => {
    const split = rules([
      line("group:greenhouse", { see: 100, hide: [] }),
      line("group:email/greenhouse", { see: 20, hide: [] }),
    ])
    const greenhouseIn = (area: AccessPlace["area"]) =>
      decide([split], at([["greenhouse", 100]], area), "claude").see
    expect([greenhouseIn("email"), greenhouseIn("texts")]).toEqual([20, 100])
  })
})

describe("decide: the line for one conversation", () => {
  const heard = line(conversationThing("c1"), { see: 45, hide: ["numbers"] })
  const reply = (
    groups?: [string, number][],
    over: Partial<AccessPlace> = {}
  ) => ({ ...at(groups), conversation: "c1", ...over })

  it("opens a reply in it where all email is closed, and lets nothing be done", () => {
    expect(decide([rules([heard], 0)], reply(), "claude")).toEqual({
      see: 45,
      hide: ["numbers"],
      act: 0,
      readFrom: "conversation:c1",
      actFrom: "dial",
    })
  })

  it("invariant: opens nothing outside it, nor for anyone else", () => {
    const drawn = rules([heard], 0)
    expect(decide([drawn], at(), "claude").see).toBe(0)
    expect(
      decide([drawn], reply([], { conversation: "c2" }), "claude").see
    ).toBe(0)
    expect(decide([drawn], reply([], { area: "docs" }), "claude").see).toBe(0)
    expect(decide([drawn], reply(), "somebody").see).toBe(0)
  })

  it.each([
    ["a person", "group:kai", [["kai", 100]]],
    ["a person in email", "group:email/kai", [["kai", 100]]],
    ["someone copied in", "group:kai", [["kai", 55]]],
    ["a topic", "group:garden", [["garden", 45]]],
    ["a kind of sender", "group:strangers", [["strangers", 55]]],
    [
      "a topic from a kind of sender",
      "group:garden+known",
      [
        ["garden", 90],
        ["known", 100],
      ],
    ],
  ] satisfies [string, string, [string, number][]][])(
    "invariant: does not outweigh a line that closes %s",
    (_, thing, groups) => {
      const closed = line(thing, { see: 0, hide: [] })
      expect(
        decide([rules([heard, closed])], reply(groups), "claude").see
      ).toBe(0)
      // The same mail outside the line's reach is still heard.
      expect(decide([rules([heard, closed])], reply(), "claude").see).toBe(45)
    }
  )

  it("does not give less for a line that gives someone more", () => {
    const more = line("group:kai", { see: 100, hide: [] })
    expect(
      decide([rules([heard, more])], reply([["kai", 100]]), "claude")
    ).toMatchObject({ see: 45, hide: ["numbers"] })
  })

  it("gives way to a line for that one mail", () => {
    const one = line("item:email:m1", { see: 0, hide: [] })
    expect(
      decide([rules([heard, one])], reply([], { item: "m1" }), "claude").see
    ).toBe(0)
    expect(
      decide(
        [rules([heard, one])],
        reply([], { item: "reply:m1", partOf: "m1" }),
        "claude"
      ).see
    ).toBe(0)
  })

  it("invariant: is no part of any rules the owner can save", () => {
    const checked = validateGateAccessRules({ ...rules([]), lines: [heard] })
    expect(checked.ok).toBe(false)
  })
})

describe("decide: kinds of sender", () => {
  const see = (lines: GateAccessLine[], ...ids: string[]) =>
    decide(
      [rules(lines)],
      at(ids.map((id): [string, number] => [id, 100])),
      "claude"
    ).see

  it("invariant: a kind anyone can put themselves in only ever closes", () => {
    expect(
      see([line("group:strangers", { see: 100, hide: [] })], "strangers")
    ).toBe(45)
    expect(
      see([line("group:strangers", { see: 0, hide: [] })], "strangers")
    ).toBe(0)
  })

  it("lets someone named through though strangers are closed", () => {
    expect(
      see(
        [
          line("group:strangers", { see: 0, hide: [] }),
          line("group:kai", { see: 100, hide: [] }),
        ],
        "strangers",
        "kai"
      )
    ).toBe(100)
  })
})

describe("decide: a topic is a guess", () => {
  const open = rules([
    line("group:garden", { see: 100, hide: ["numbers"], act: 2 }),
  ])
  const closed = rules([line("group:garden", { see: 0, hide: [], act: 0 })])

  it("opens only on a strong guess", () => {
    expect(decide([open], at([["garden", 70]]), "claude").see).toBe(100)
    expect(decide([open], at([["garden", 69]]), "claude").see).toBe(45)
  })

  it("closes on a fair one", () => {
    expect(decide([closed], at([["garden", 40]]), "claude").see).toBe(0)
    expect(decide([closed], at([["garden", 39]]), "claude").see).toBe(45)
  })

  it("counts only in the areas it names", () => {
    expect(decide([open], at([["garden", 99]], "money"), "claude").see).toBe(25)
  })

  it("invariant: never lets a step go without asking, and can hold one back", () => {
    expect(decide([open], at([["garden", 100]]), "claude").act).toBe(1)
    expect(decide([closed], at([["garden", 100]]), "claude").act).toBe(0)
  })
})

describe("decide: layers", () => {
  it("invariant: a layer nobody signed never lets more through", () => {
    const signed = rules([line("area:email", { see: 25, hide: ["people"] })])
    const forged = rules(
      [line("area:email", { see: 100, hide: [], act: 2 })],
      5
    )
    expect(levelOf(decide([signed, forged], at(), "claude"))).toEqual({
      see: 25,
      hide: ["people"],
      act: 1,
    })
  })

  it("applies one that takes access away, and says which line did", () => {
    const shut = rules([line("area:email", { see: 0, hide: [], act: 0 })])
    expect(decide([rules([]), shut], at(), "claude")).toMatchObject({
      see: 0,
      act: 0,
      readFrom: "area:email",
      actFrom: "area:email",
    })
  })
})

// A small fixed generator (mulberry32), so a failure is the same failure on every run. All of its
// steps are 32-bit: one that rounds falls into a short cycle and draws the same few rules again.
function random(seed: number) {
  let state = seed
  return (max: number) => {
    state = (state + 0x6d_2b_79_f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * max)
  }
}

describe("decide: whatever the owner drew", () => {
  const next = random(7)
  const reading = () => ({
    see: next(101),
    hide: ACCESS_HIDES.filter(() => next(2) === 0),
  })
  const anyRules = (): GateAccessRules =>
    rules(
      [
        "area:email",
        "group:garden",
        "group:greenhouse",
        "group:kai",
        "item:email:m1",
      ]
        .filter(() => next(3) > 0)
        .map((thing) =>
          line(thing, {
            ...(next(3) > 0 ? reading() : {}),
            act: ([0, 1, 2] as const)[next(3)] ?? 0,
          })
        ),
      next(6)
    )
  const anyPlace = () =>
    at(
      [
        ["garden", next(101)],
        ...(next(2) === 0 ? [["greenhouse", 100] as [string, number]] : []),
        ...(next(2) === 0 ? [["kai", 100] as [string, number]] : []),
      ],
      "email",
      next(4) === 0 ? "m1" : undefined
    )

  it("invariant: a second layer only ever takes access away", () => {
    for (let run = 0; run < 1_000; run++) {
      const first = anyRules()
      const place = anyPlace()
      const before = decide([first], place, "claude")
      const after = decide([first, anyRules()], place, "claude")
      if (!noWider(after, before) || after.act > before.act)
        throw new Error(JSON.stringify({ first, place, before, after }))
    }
  })

  it("invariant: a topic too weak to open never lets more through than no topic", () => {
    for (let run = 0; run < 1_000; run++) {
      const drawn = anyRules()
      const place = anyPlace()
      const others = place.groups.filter((group) => group.id !== "garden")
      const without = decide([drawn], { ...place, groups: others }, "claude")
      const with_ = decide(
        [drawn],
        { ...place, groups: [...others, { id: "garden", sure: next(70) }] },
        "claude"
      )
      if (!noWider(with_, without) || with_.act > without.act)
        throw new Error(JSON.stringify({ drawn, place, without, with_ }))
    }
  })
})

describe("the main dial", () => {
  it("invariant: an edition that has shipped never changes", () => {
    // The owner signed what this edition says. For new defaults, add an edition and its hash.
    expect(
      ACCESS_EDITIONS.map((edition) =>
        createHash("sha256").update(JSON.stringify(edition)).digest("hex")
      )
    ).toEqual([
      "80bb6612206c9d8e990f815b4656a0644972535b751f81c4a9cbf4f76edbb4c2",
      "b9656b83a7bd612db211c2aa73e8a87dbe8544a73631a262f9dfcb581094fdb1",
    ])
  })

  it("invariant: rules from an edition this eido does not have open nothing", () => {
    expect(
      dialLevel(
        { edition: ACCESS_EDITIONS.length + 1, dial: 5 },
        "email",
        "claude"
      )
    ).toMatchObject({ see: 0, act: 0 })
  })

  it("invariant: each setting gives everyone at least what the one before gave", () => {
    for (let dial = 1; dial < ACCESS_DIAL.length; dial++)
      for (const area of ACCESS_AREAS) {
        const before = dialLevel({ edition: 1, dial: dial - 1 }, area, "claude")
        const after = dialLevel({ edition: 1, dial }, area, "claude")
        expect(noWider(before, after), `${String(dial)} ${area}`).toBe(true)
        expect(after.act).toBeGreaterThanOrEqual(before.act)
      }
  })

  it("leaves eido itself as it was at every setting", () => {
    expect(dialLevel({ edition: 1, dial: 0 }, "email", "eido")).toEqual({
      see: 100,
      hide: [],
      act: 2,
    })
  })
})

describe("widest", () => {
  it("finds what one company opens in an area that is closed", () => {
    const drawn = rules(
      [line("group:greenhouse", { see: 25, hide: [], act: 1 })],
      0
    )
    expect(widest([drawn], "email", "claude")).toEqual({ see: 25, act: 1 })
    expect(widest([rules([], 0)], "email", "claude")).toEqual({
      see: 0,
      act: 0,
    })
  })

  it("finds what one item opens, and only in its own area", () => {
    const drawn = rules([line("item:docs:a:b", { see: 100, hide: [] })], 0)
    expect(widest([drawn], "docs", "claude").see).toBe(100)
    expect(widest([drawn], "email", "claude").see).toBe(0)
  })

  it("does not count a topic outside its areas", () => {
    const drawn = rules([line("group:garden", { see: 100, hide: [] })], 0)
    expect(widest([drawn], "money", "claude").see).toBe(0)
  })
})

describe("accessChanges", () => {
  const parties = ["claude", "eido"]

  it("says nothing changed when nothing did", () => {
    expect(accessChanges([rules([])], [rules([])], parties)).toEqual([])
  })

  it("names what a line opens, and that it is wider", () => {
    const after = rules([line("group:greenhouse", { see: 100, hide: [] })])
    const changes = accessChanges([rules([])], [after], parties)
    expect(new Set(changes.map((change) => change.thing))).toEqual(
      new Set(["group:greenhouse"])
    )
    expect(changes.find((change) => change.area === "texts")).toMatchObject({
      party: "claude",
      wider: true,
      before: { see: 25 },
      after: { see: 100 },
    })
  })

  it("counts hiding one thing fewer as wider, even with less of the text", () => {
    const before = rules([line("area:email", { see: 80, hide: ["amounts"] })])
    const after = rules([line("area:email", { see: 45, hide: [] })])
    expect(
      accessChanges([before], [after], parties).map((change) => change.wider)
    ).toEqual([true])
  })

  it("counts closing as not wider", () => {
    const after = rules([line("area:email", { see: 0, hide: [], act: 0 })])
    expect(accessChanges([rules([])], [after], parties)).toMatchObject([
      { thing: "area:email", wider: false },
    ])
  })
})

describe("a person or a company where nothing says who it is from", () => {
  const parties = ["claude"]
  const AREAS = ["money", "docs", "calendar", "todos"] as const
  const place = (area: AccessPlace["area"]) =>
    at(
      [
        ["kai", 100],
        ["strangers", 55],
      ],
      area
    )

  it("invariant: opens nothing there, and still closes what stored rules closed", () => {
    for (const area of AREAS) {
      const drawn = (level: number, act: 0 | 2) => {
        const { see, act: may } = decide(
          [
            rules([
              line(`area:${area}`, { see: 45, hide: [], act: 1 }),
              line(`group:${area}/kai`, { see: level, hide: [], act }),
            ]),
          ],
          place(area),
          "claude"
        )
        return [see, may]
      }
      expect(drawn(100, 2)).toEqual([45, 1])
      expect(drawn(0, 0)).toEqual([0, 0])
    }
  })

  it("does not count towards what a tool could give, or show as a change", () => {
    const drawn = rules([line("group:kai", { see: 100, hide: [] })], 0)
    expect(AREAS.map((area) => widest([drawn], area, "claude").see)).toEqual([
      0, 0, 0, 0,
    ])
    expect(
      accessChanges([rules([], 0)], [drawn], parties).map(({ area }) => area)
    ).toEqual(["email", "texts"])
  })

  it("invariant: ending a stored line that closed there is still opening", () => {
    const stored = rules([line("group:calendar/kai", { act: 0 })])
    expect(accessChanges([stored], [rules([])], parties)).toMatchObject([
      { thing: "group:calendar/kai", area: "calendar", wider: true },
    ])
    expect(accessChanges([rules([])], [stored], parties)).toEqual([])
    expect(opensAccess([stored], [rules([])], parties)).toBe(true)
  })

  it("says where each kind of group does something", () => {
    expect(groupAreas(kai)).toEqual(["email", "texts"])
    expect(groupAreas({ ...kai, areas: ["texts", "money"] })).toEqual(["texts"])
    expect(groupAreas(known)).toEqual(["email", "texts"])
    // An event with guests may be anyone's.
    expect(groupAreas(strangers)).toEqual(["email", "texts", "calendar"])
    expect(groupAreas({ ...garden, areas: ["docs", "email"] })).toEqual([
      "email",
      "docs",
    ])
  })
})

describe("invariant: a change that opens anything anywhere is called wider", () => {
  const parties = ["claude"]

  it("sees what a line held back beside another group", () => {
    // Kai's line says what the area says, so alone it changes nothing.
    const both = rules([
      line("area:email", { see: 45, hide: [] }),
      line("group:kai", { see: 45, hide: [] }),
      line("group:greenhouse", { see: 100, hide: [] }),
    ])
    const one = rules(both.lines.filter((l) => l.thing !== "group:kai"))
    expect(opensAccess([both], [one], parties)).toBe(true)
  })

  it("does not count a rule that is moved to fewer of the same items", () => {
    const wide = rules([line("group:garden", { see: 100, hide: [] })])
    const to = (thing: string, ...others: GateAccessRules["lines"]) =>
      opensAccess(
        [{ ...wide, lines: [...wide.lines, ...others] }],
        [
          {
            ...wide,
            lines: [line(thing, { see: 100, hide: [] }), ...others],
          },
        ],
        parties
      )
    expect(to("group:garden+known")).toBe(false)
    expect(to("group:email/garden")).toBe(false)
    // Closer than the kind of sender now, so it lets through what that one held back.
    expect(
      to("group:garden+known", line("group:known", { see: 0, hide: [] }))
    ).toBe(true)
    // Someone named is not known to be of that kind.
    expect(
      opensAccess(
        [rules([line("group:known", { see: 100, hide: [] })])],
        [rules([line("group:kai", { see: 100, hide: [] })])],
        parties
      )
    ).toBe(true)
  })

  it("counts a group that now matches other people as wider", () => {
    const closed = rules([line("group:kai", { see: 0, hide: [] })])
    const other = {
      ...closed,
      groups: closed.groups.map((group) =>
        group.id === "kai" ? { ...group, match: ["else.example"] } : group
      ),
    }
    expect(opensAccess([closed], [other], parties)).toBe(true)
  })

  describe("a group no rule names", () => {
    const none = rules([])
    const withKai = (change: Partial<GateAccessGroup>, id = "kai") => ({
      ...none,
      groups: none.groups.map((group) =>
        group.id === "kai" ? { ...kai, ...change, id } : group
      ),
    })
    const two = [...kai.match, "kai@else.example"]

    it.each([
      ["another address", withKai({ match: two })],
      ["one address in place of another", withKai({ match: ["else.example"] })],
      ["another name", withKai({ name: "Someone else" })],
      ["another kind", withKai({ kind: "company" })],
      ["another group under its name", withKai({ match: two }, "kai-2")],
      [
        "its name in other letters",
        withKai({ name: ` ${kai.name.toUpperCase()}` }, "kai-2"),
      ],
      [
        "other words for a topic",
        {
          ...none,
          groups: none.groups.map((group) =>
            group.id === "garden" ? { ...group, about: "everything" } : group
          ),
        },
      ],
    ])("takes a signature for %s", (_, after) => {
      expect(opensAccess([none], [after], parties)).toBe(true)
    })

    it("takes one for two that swap their names", () => {
      const swapped = none.groups.map((group) =>
        group.id === "kai"
          ? { ...group, name: greenhouse.name }
          : group.id === "greenhouse"
            ? { ...group, name: kai.name }
            : group
      )
      expect(opensAccess([none], [{ ...none, groups: swapped }], parties)).toBe(
        true
      )
    })

    it("can lose an address or go, and a new one can come, with a tap", () => {
      const wide = withKai({ match: two })
      const without = none.groups.filter(({ id }) => id !== "kai")
      expect(opensAccess([wide], [none], parties)).toBe(false)
      expect(opensAccess([none], [{ ...none, groups: without }], parties)).toBe(
        false
      )
      const rowan = { ...kai, id: "rowan", name: "Rowan Hale" }
      expect(
        opensAccess(
          [none],
          [{ ...none, groups: [...none.groups, rowan] }],
          parties
        )
      ).toBe(false)
    })

    it("does not come back wider after it went", () => {
      const gone = {
        ...none,
        groups: none.groups.filter(({ id }) => id !== "kai"),
      }
      expect(opensAccess([none, gone], [none], parties)).toBe(false)
      for (const id of ["kai", "kai-2"])
        expect(
          opensAccess([none, gone], [withKai({ match: two }, id)], parties)
        ).toBe(true)
    })
  })

  it("counts an address taken out of a group a rule closes as opening", () => {
    const closed = rules([line("group:kai", { see: 0, hide: [] })])
    const wide = {
      ...closed,
      groups: closed.groups.map((group) =>
        group.id === "kai"
          ? { ...group, match: [...group.match, "kai@else.example"] }
          : group
      ),
    }
    expect(opensAccess([wide], [closed], parties)).toBe(true)
  })

  it("counts letting earlier settings speak again as opening, and ending them as closing", () => {
    const before = rules([line("area:todos", { act: 1 })])
    const ended = { ...before, linesOnly: true as const }
    expect(opensAccess([before], [ended], parties)).toBe(false)
    expect(opensAccess([before, ended], [ended], parties)).toBe(false)
    expect(opensAccess([before, ended], [before], parties)).toBe(true)
  })

  it("does not take a line for something else as having let it through already", () => {
    const before = rules(
      [
        line("group:strangers", { act: 0 }),
        line("group:greenhouse", { act: 2 }),
        line("item:email:m1", { act: 1 }),
      ],
      5
    )
    // The second item could be a stranger's, who got nothing done until now.
    const after = {
      ...before,
      lines: [...before.lines, line("item:email:m2", { act: 1 })],
    }
    expect(opensAccess([before], [after], parties)).toBe(true)
    expect(opensAccess([after], [before], parties)).toBe(true)
  })

  it("sees a line that says what another already did, and overrides one that closed", () => {
    // Mail about the garden from Kai, who is new here: the closed line held Kai's own back.
    const before = rules([
      line("group:kai", { see: 45, hide: [] }),
      line("group:garden+strangers", { see: 0, hide: [] }),
    ])
    const after = {
      ...before,
      lines: [...before.lines, line("group:garden+kai", { see: 45, hide: [] })],
    }
    expect(opensAccess([before], [after], parties)).toBe(true)
  })

  it("whatever was drawn before and after, whatever an item is", () => {
    const next = random(77)
    const pick = <T>(list: readonly T[]): T => {
      const one = list[next(list.length)]
      if (one === undefined) throw new Error("empty")
      return one
    }
    const things = [
      "area:email",
      "group:garden",
      "group:greenhouse",
      "group:email/greenhouse",
      "group:kai",
      "group:known",
      "group:strangers",
      "group:garden+known",
      "group:garden+kai",
      "group:email/garden+strangers",
      "item:email:m1",
      "item:email:m2",
    ]
    // Few lines, few levels and one edit, all about the same half: another change that opens
    // something plainly would hide the one that is hard to see.
    const draw = (): [GateAccessRules, GateAccessRules] => {
      const changes = next(4) === 0
      const drawn = (thing: string) =>
        line(
          thing,
          changes
            ? { act: pick([0, 1, 2] as const) }
            : {
                see: pick([0, 45, 100]),
                hide: next(3) === 0 ? ["amounts" as const] : [],
              }
        )
      const before = rules(
        things.filter(() => next(4) === 0).map(drawn),
        next(6)
      )
      const lines = new Map(before.lines.map((own) => [own.thing, own]))
      const edited =
        next(3) > 0 && lines.size > 0 ? pick([...lines.keys()]) : pick(things)
      if (lines.has(edited) && next(4) > 0) lines.delete(edited)
      else lines.set(edited, drawn(edited))
      return [
        before,
        {
          ...before,
          dial: next(20) === 0 ? next(6) : before.dial,
          lines: [...lines.values()],
        },
      ]
    }
    const senders = [
      [],
      ["greenhouse"],
      ["kai"],
      ["greenhouse", "known"],
      ["kai", "known"],
      ["kai", "strangers"],
      ["known"],
      ["strangers"],
      ["greenhouse", "kai", "known"],
    ]
    /** Every kind of item the lines can tell apart: one in a group no line names is like any other. */
    const placesIn = (layers: readonly GateAccessRules[]): AccessPlace[] => {
      const named = new Set(
        layers.flatMap(({ lines }) =>
          lines.flatMap(({ thing }) => thing.split(/[:/+]/))
        )
      )
      const mixes = new Map(
        senders.map((ids) => {
          const people = ids.filter((id) => named.has(id))
          return [people.join(), people] as const
        })
      )
      const items = (
        [
          [undefined, undefined],
          ["m1", undefined],
          ["m2", undefined],
          ["m1", "m2"],
        ] as const
      ).filter((ids) => ids.every((id) => id === undefined || named.has(id)))
      return (named.has("garden") ? [0, 55, 100] : [0]).flatMap((sure) =>
        [...mixes.values()].flatMap((people) =>
          // Whoever is only copied in counts for less than who sent it.
          (people.length === 0 ? [100] : [100, 55]).flatMap((from) =>
            items.map(([item, partOf]) => ({
              ...at(
                [
                  ["garden", sure],
                  ...people.map((id) => [id, from] as [string, number]),
                ],
                "email",
                item
              ),
              ...(partOf === undefined ? {} : { partOf }),
            }))
          )
        )
      )
    }
    const widerAt = (before: GateAccessRules, after: GateAccessRules) =>
      placesIn([before, after]).find((place) => {
        const was = decide([before], place, "claude")
        const is = decide([after], place, "claude")
        return !noWider(is, was) || is.act > was.act
      })
    let quiet = 0
    let needless = 0
    for (let run = 0; run < 500; run++) {
      const [before, after] = draw()
      const opens = opensAccess([before], [after], parties)
      const wider = widerAt(before, after)
      if (wider !== undefined && !opens)
        throw new Error(JSON.stringify({ before, after, wider }))
      if (!opens) quiet++
      else if (wider === undefined) needless++
    }
    expect(quiet).toBeGreaterThan(150)
    // It may ask for the passkey where nothing opens, but seldom.
    expect(needless).toBeLessThan(50)
    // Under a second, and several on a busy runner.
  }, 20_000)
})

describe("the list of real names", () => {
  const parties = ["claude", "eido"]
  const listing = (...groups: Partial<GateAccessGroup>[]): GateAccessRules => ({
    ...rules([]),
    groups: groups.map((group) => ({
      ...kai,
      match: ["kai@yard.example"],
      ...group,
    })),
  })

  it("says whose name starts to show, once for each party that reads", () => {
    const [before, after] = [listing({}), listing({ showName: true })]
    expect(accessChanges([before], [after], parties)).toMatchObject([
      {
        party: "claude",
        thing: "group:kai",
        area: "email",
        before: { see: 45 },
        after: { see: 45 },
        wider: true,
        name: "shown",
      },
    ])
    expect(accessChanges([after], [before], parties)).toMatchObject([
      { party: "claude", thing: "group:kai", wider: false, name: "hidden" },
    ])
    expect(opensAccess([before], [after], ["eido"])).toBe(false)
  })

  it("invariant: a name never joins the list without opening, whatever is open", () => {
    const off = (one: GateAccessRules) => ({ ...one, dial: 0 })
    const [before, after] = [listing({}), listing({ showName: true })]
    expect(opensAccess([off(before)], [off(after)], parties)).toBe(true)
    expect(opensAccess([before], [off(after)], parties)).toBe(true)
    expect(opensAccess([after], [before], parties)).toBe(false)
    // Put back on after the owner took it off is new again.
    expect(opensAccess([after, before], [after], parties)).toBe(true)
  })

  // Opening is also a group that comes to stand for more, which takes the passkey too.
  it("invariant: whatever the list was and becomes, opening is a name that shows and did not", () => {
    const next = random(23)
    const pick = <T>(list: readonly T[]): T => {
      const one = list[next(list.length)]
      if (one === undefined) throw new Error("empty")
      return one
    }
    const NAMES = ["Dana Whitlock", "dana whitlock", "Kai Moss", "Blue Heron"]
    const ENTRIES = [
      "dana@yard.example",
      "kai@crew.yard.example",
      "yard.example",
      "crew.yard.example",
      "+15550100199",
    ]
    const draw = () =>
      listing(
        ...["a", "b", "c"]
          .filter(() => next(3) > 0)
          .map((id): Partial<GateAccessGroup> => ({
            id,
            kind: pick(["person", "company"] as const),
            name: pick(NAMES),
            match: ENTRIES.filter(() => next(3) === 0),
            ...(next(4) > 0 ? { showName: true as const } : {}),
          }))
      )
    const people: KnownPerson[] = [
      "dana@yard.example",
      "kai@crew.yard.example",
      "else@yard.example",
      "else@crew.yard.example",
      "+15550100199",
    ].flatMap((address) =>
      [...NAMES, "Robin Vale", undefined].map((name) => ({ address, name }))
    )
    const items = [[], ...people.map((one) => [one])]
    // Two on one item: the listed one's name may be hidden by the other's.
    for (let i = 0; i < 40; i++) items.push([pick(people), pick(people)])
    const shows = (layers: GateAccessRules[]) =>
      new Set([
        ...people.flatMap((person, i) =>
          isListed(layers, person) ? [`listed ${String(i)}`] : []
        ),
        ...items.flatMap((item, i) =>
          namesShown(layers, item).map(
            (name) => `${String(i)} ${name.toLowerCase()}`
          )
        ),
      ])
    // The other thing that takes a signature here: a group that was there, by its id or else by
    // its name, and now is of another kind, has another name or holds an address it did not.
    const standsForMore = (before: GateAccessRules[], after: GateAccessRules) =>
      after.groups.some((group) =>
        before.some(({ groups }) => {
          const own = groups.filter(({ id }) => id === group.id)
          const were =
            own.length > 0
              ? own
              : groups.filter(
                  ({ name }) => name.toLowerCase() === group.name.toLowerCase()
                )
          return were.some(
            (was) =>
              was.kind !== group.kind ||
              was.name !== group.name ||
              group.match.some((entry) => !was.match.includes(entry))
          )
        })
      )
    let opened = 0
    let closed = 0
    for (let run = 0; run < 1_500; run++) {
      const before = next(3) === 0 ? [draw(), draw()] : [draw()]
      const after = [next(3) === 0 ? pick(before) : draw()]
      const had = shows(before)
      const more = [...shows(after)].filter((one) => !had.has(one))
      const opens = opensAccess(before, after, parties)
      const meant = after.some((layer) => standsForMore(before, layer))
      if (opens !== (more.length > 0 || meant))
        throw new Error(JSON.stringify({ before, after, opens, more }))
      if (opens) opened++
      else closed++
    }
    expect(Math.min(opened, closed)).toBeGreaterThan(200)
  }, 30_000)
})

describe("accessRulesProblem", () => {
  const problem = (change: Partial<GateAccessRules>) =>
    accessRulesProblem({ ...rules([]), ...change })

  it("accepts a sound document", () => {
    expect(
      problem({ lines: [line("area:email", { see: 5, hide: [] })] })
    ).toBeUndefined()
  })

  it.each([
    ["listed twice", { groups: [greenhouse, greenhouse] }],
    ["no area", { groups: [{ ...greenhouse, kind: "topic" as const }] }],
    ["no address", { groups: [{ ...greenhouse, match: [] }] }],
    [
      "same two things",
      {
        lines: [line("area:email", { act: 1 }), line("area:email", { act: 0 })],
      },
    ],
    ["what is hidden", { lines: [line("area:email", { see: 5 })] }],
    ["sets nothing", { lines: [line("area:email", {})] }],
    ["not there", { lines: [line("group:nobody", { act: 1 })] }],
    ["does not have", { lines: [line("area:photos", { act: 1 })] }],
    ["does not have", { lines: [line("item:photos:1", { act: 1 })] }],
    ["not a topic", { lines: [line("group:greenhouse+kai", { act: 1 })] }],
    ["does not know", { groups: [{ ...known, match: ["vip"] }] }],
    ["no name to show", { groups: [{ ...known, showName: true as const }] }],
    ["no name to show", { groups: [{ ...garden, showName: true as const }] }],
    // One of the entries is enough, in whatever form.
    ...["gmail.com", "@Yahoo.co.uk", "mail.icloud.com"].map(
      (entry): [string, Partial<GateAccessRules>] => [
        "anyone can have an address",
        {
          groups: [
            { ...kai, match: ["kai@yard.example", entry], showName: true },
          ],
        },
      ]
    ),
  ])("refuses one with %s", (words, change) => {
    expect(problem(change)).toContain(words)
  })

  it("lets a real name show by an address at a mail provider, and by a domain of their own", () => {
    for (const match of [
      ["kai@gmail.com"],
      ["yard.example"],
      ["b\u00FCro.example"],
    ])
      expect(
        problem({ groups: [{ ...kai, match, showName: true }] })
      ).toBeUndefined()
    // A rule about a whole provider is fine: it names nobody.
    expect(problem({ groups: [{ ...kai, match: ["gmail.com"] }] })).toBe(
      undefined
    )
  })

  describe("for rules about to be saved", () => {
    const saved = (
      change: Partial<GateAccessRules>,
      inForce: GateAccessRules[] = [rules([])]
    ) => accessRulesProblem({ ...rules([]), ...change }, inForce)
    const national = { ...kai, match: ["020 7946 0958"] }

    it.each([
      [
        "a line for a person where nobody is named",
        "Kai can only be found in email and texts",
        { lines: [line("group:calendar/kai", { act: 0 })] },
      ],
      [
        "one for a topic from them",
        "Kai can only be found in email and texts",
        { lines: [line("group:docs/garden+kai", { act: 0 })] },
      ],
      [
        "a kind of sender in files",
        "email, texts and the calendar",
        { lines: [line("group:docs/strangers", { act: 0 })] },
      ],
      [
        "a person who counts only in money",
        "Kai can only be found in email and texts",
        { groups: [{ ...kai, areas: ["money" as const] }] },
      ],
      [
        "a number without its country",
        "020 7946 0958 has no country code",
        { groups: [national] },
      ],
    ])("refuses %s", (_, words, change) => {
      expect(problem(change)).toBeUndefined()
      expect(saved(change)).toContain(words)
      // What is stored already loads, and stays when another line is closed.
      expect(saved(change, [{ ...rules([]), ...change }])).toBeUndefined()
    })

    it("takes what does something", () => {
      expect(
        saved({
          groups: [{ ...kai, match: ["+44 20 7946 0958"] }, garden, strangers],
          lines: [
            line("group:texts/kai", { act: 0 }),
            line("group:kai", { see: 0, hide: [] }),
            line("group:calendar/strangers", { see: 5, hide: [] }),
          ],
        })
      ).toBeUndefined()
    })
  })
})

describe("AI models eido can ask", () => {
  const everywhere = ACCESS_EDITIONS.flatMap((ticks, at) =>
    ticks.flatMap((_, dial) =>
      ACCESS_AREAS.map((area) => ({ edition: at + 1, dial, area }))
    )
  )
  const own = (extra: Partial<GateAccessLine>): GateAccessRules => ({
    edition: LATEST_EDITION,
    dial: 0,
    groups: [],
    lines: [
      {
        party: "anthropic",
        thing: "area:email",
        see: 100,
        hide: [],
        ...extra,
      },
    ],
  })
  const at = { area: "email", groups: [] } as const

  it("invariant: no dial setting opens a model outside the Mac", () => {
    for (const { id, zone } of MODEL_PARTIES)
      if (zone === "outside")
        for (const { area, ...rules } of everywhere)
          expect(dialLevel(rules, area, id).see, id).toBe(0)
  })

  it("invariant: the dial opens Apple's model at its widest setting alone, and nothing sensitive", () => {
    const open = everywhere.filter(
      ({ area, ...rules }) => dialLevel(rules, area, "apple").see > 0
    )
    expect(
      open.map(({ area, edition, dial }) => [area, edition, dial])
    ).toEqual(
      // Memories are closed at every setting of the dial (ADR 0027).
      ACCESS_AREAS.filter((area) => area !== "memories").map((area) => [
        area,
        2,
        5,
      ])
    )
    for (const { area, ...rules } of open)
      expect(dialLevel(rules, area, "apple").hide).toContain("sensitive")
  })

  it("changes nothing, whatever a line says", () => {
    for (const { id } of MODEL_PARTIES)
      for (const area of ACCESS_AREAS) expect(mostAct(id, area)).toBe(0)
    expect(accessRulesProblem(own({ act: 1 }))).toMatch(/can only read/)
    expect(accessRulesProblem(own({ act: 0 }))).toBeUndefined()
  })

  it("is asked when the Mac's answer is not good enough, unless the line says otherwise", () => {
    expect(decide([own({})], at, "anthropic").when).toBeUndefined()
    expect(decide([own({ when: "first" })], at, "anthropic").when).toBe("first")
    expect(accessRulesProblem(own({ when: "only" }))).toBeUndefined()
    expect(accessRulesProblem(own({ party: "claude", when: "first" }))).toMatch(
      /cannot ask/
    )
    const { party, thing } = own({}).lines[0] ?? { party: "", thing: "" }
    expect(
      accessRulesProblem({
        ...own({}),
        lines: [{ party, thing, act: 0, when: "first" }],
      })
    ).toBeDefined()
  })

  it("invariant: being asked before the Mac opens more, and back again never does", () => {
    const opens = (
      before: GateAccessLine["when"],
      after: GateAccessLine["when"]
    ) =>
      opensAccess(
        [own(before === undefined ? {} : { when: before })],
        [own(after === undefined ? {} : { when: after })],
        ["anthropic"]
      )
    for (const wide of ["first", "only"] as const) {
      expect(opens(undefined, wide)).toBe(true)
      expect(opens("fails", wide)).toBe(true)
      expect(opens(wide, "fails")).toBe(false)
      expect(opens(wide, undefined)).toBe(false)
    }
    // Later questions of a conversation go to the Mac before one, and never before the other.
    expect(opens("first", "only")).toBe(true)
    expect(opens("only", "first")).toBe(false)
    expect(
      accessChanges(
        [own({ when: "only" })],
        [own({ when: "first" })],
        ["anthropic"]
      )
    ).toHaveLength(1)
  })

  it("invariant: every layer and every matching line has to let it be asked first", () => {
    const when = (layers: GateAccessRules[], place: AccessPlace = at) =>
      decide(layers, place, "anthropic").when ?? "fails"
    expect(when([own({ when: "first" }), own({})])).toBe("fails")
    expect(when([own({}), own({ when: "first" })])).toBe("fails")
    expect(when([own({ when: "first" }), own({ when: "only" })])).toBe("first")
    expect(when([own({ when: "only" }), own({ when: "first" })])).toBe("first")
    const group = (id: string): GateAccessGroup => ({
      id,
      kind: "person",
      name: id,
      match: [`${id}@example.com`],
      about: "",
      areas: [],
    })
    const line = (id: string, more: Partial<GateAccessLine>) => ({
      party: "anthropic",
      thing: `group:${id}`,
      see: 100,
      hide: [],
      ...more,
    })
    const both = {
      ...own({}),
      groups: [group("ada"), group("bea")],
      lines: [line("ada", { when: "only" }), line("bea", {})],
    }
    const groups = [
      { id: "ada", sure: 100 },
      { id: "bea", sure: 100 },
    ]
    expect(when([both], { area: "email", groups })).toBe("fails")
    expect(when([both], { area: "email", groups: groups.slice(0, 1) })).toBe(
      "only"
    )
  })
})

describe("what an item is kept in", () => {
  const layers = [
    rules([
      line("item:todos:p1", { see: 40, hide: ["amounts"] }),
      line("item:todos:p2", { see: 0, hide: [] }, "scout"),
      line("item:email:p1", { see: 0, hide: [] }),
    ]),
    rules([
      line("item:todos:p3", { see: 15 }),
      line("item:todos:p4", { act: 0 }),
    ]),
  ]
  const own = { see: 60, hide: ["when" as const] }
  const todos = { area: "todos" as const, party: "claude" }

  it("only takes away, by the lines of this party in this area that say how much gets through", () => {
    expect(heldTo(own, layers, todos, [])).toEqual(own)
    expect(heldTo(own, layers, todos, ["p1", "p2", "p4"])).toEqual({
      see: 40,
      hide: ["amounts", "when"],
    })
    expect(heldTo({ see: 5, hide: [] }, layers, todos, ["p3"]).see).toBe(5)
  })

  it("invariant: may be any single item a line is about where nobody knows it", () => {
    expect(heldTo(own, layers, todos).see).toBe(15)
    expect(heldTo(own, layers, { ...todos, party: "scout" }).see).toBe(0)
    // Nothing in the owner's mail is kept in anything else that a line can name.
    expect(heldTo(own, layers, { ...todos, area: "email" })).toEqual(own)
  })

  it("invariant: taking away a line that may hold another item back opens that one", () => {
    const event = line("item:calendar:e1", { see: 60 })
    const before = rules([event, line("item:calendar:home", { see: 15 })])
    const after = rules([event])
    const place = { area: "calendar" as const, party: "claude" }
    const sees = (one: GateAccessRules) =>
      heldTo(
        decide([one], { area: "calendar", groups: [], item: "e1" }, "claude"),
        [one],
        place,
        ["home"]
      ).see
    expect([sees(before), sees(after)]).toEqual([15, 60])
    expect(opensAccess([before], [after], ["claude"])).toBe(true)
    // One that held nothing back is closed with a tap, and so is one of another area.
    const dropsLast = (...all: GateAccessLine[]) =>
      opensAccess(
        [{ ...rules(all), dial: 0 }],
        [{ ...rules(all.slice(0, 1)), dial: 0 }],
        ["claude"]
      )
    expect(dropsLast(event, line("item:calendar:home", { see: 60 }))).toBe(
      false
    )
    expect(
      dropsLast(
        line("item:email:m1", { see: 60 }),
        line("item:email:m2", { see: 15 })
      )
    ).toBe(false)
  })

  it("finds the lines about single items in every layer", () => {
    expect(itemLines(layers, todos).map(({ id }) => id)).toEqual([
      "p1",
      "p3",
      "p4",
    ])
    expect(itemLines(layers, todos, ["p3"]).map(({ id }) => id)).toEqual(["p3"])
  })
})
