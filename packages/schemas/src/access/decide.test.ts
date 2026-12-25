import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import type {
  GateAccessGroup,
  GateAccessLine,
  GateAccessRules,
} from "../generated/types"
import {
  accessChanges,
  accessRulesProblem,
  decide,
  groupAreas,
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
} from "./model"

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

// A small fixed generator, so a failure is the same failure on every run.
function random(seed: number) {
  let state = seed
  return (max: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return Math.floor((state / 2_147_483_648) * max)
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
    for (let run = 0; run < 3_000; run++) {
      const first = anyRules()
      const place = anyPlace()
      const before = decide([first], place, "claude")
      const after = decide([first, anyRules()], place, "claude")
      if (!noWider(after, before) || after.act > before.act)
        throw new Error(JSON.stringify({ first, place, before, after }))
    }
  })

  it("invariant: a topic too weak to open never lets more through than no topic", () => {
    for (let run = 0; run < 3_000; run++) {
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
      "5074d778cebda5ca36ff5c7f1dd1007e4002875c915c5b9bfbab48d46704fd15",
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
    expect(accessChanges([stored], [rules([])], parties)).toEqual([])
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

  describe("whatever was drawn before and after, whatever an item is", () => {
    const SETS = 8
    const next = random(11)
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
    const half = () => ({
      ...(next(2) === 0
        ? {
            see: pick([0, 20, 45, 100]),
            hide: ACCESS_HIDES.filter(() => next(3) === 0),
          }
        : {}),
      act: pick([0, 1, 2] as const),
    })
    const draw = (from?: GateAccessRules): GateAccessRules =>
      from === undefined
        ? rules(
            things
              .filter(() => next(3) === 0)
              .map((thing) => line(thing, half())),
            next(6)
          )
        : {
            // One or two edits, as an owner makes them.
            ...from,
            dial: next(4) === 0 ? next(6) : from.dial,
            lines: [
              ...from.lines.filter(() => next(4) > 0),
              ...things
                .filter(
                  (thing) =>
                    next(8) === 0 &&
                    !from.lines.some((own) => own.thing === thing)
                )
                .map((thing) => line(thing, half())),
            ],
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
    const places = [0, 55, 100].flatMap((sure) =>
      senders.flatMap((people) =>
        // Whoever is only copied in counts for less than who sent it.
        [100, 55].flatMap((from) =>
          (
            [
              [undefined, undefined],
              ["m1", undefined],
              ["m2", undefined],
              ["m1", "m2"],
            ] as const
          ).map(([item, partOf]) => {
            const place = at(
              [
                ["garden", sure],
                ...people.map((id): [string, number] => [id, from]),
              ],
              "email",
              item
            )
            if (partOf !== undefined) place.partOf = partOf
            return place
          })
        )
      )
    )
    const sets = Array.from({ length: SETS }, () =>
      Array.from({ length: 4_000 / SETS }, () => {
        const before = draw()
        return { before, after: draw(before) }
      })
    )

    // Thousands of rules take a busy machine a while, so each set has a time limit of its own.
    it.each(sets.map((set, index) => ({ set, name: index + 1 })))(
      "set $name",
      ({ set }) => {
        let quiet = 0
        let needless = 0
        for (const { before, after } of set) {
          let wider: unknown
          for (const place of places) {
            const was = decide([before], place, "claude")
            const is = decide([after], place, "claude")
            if (!noWider(is, was) || is.act > was.act)
              wider ??= { place, was, is }
          }
          const opens = opensAccess([before], [after], parties)
          if (wider !== undefined && !opens)
            throw new Error(JSON.stringify({ before, after, wider }))
          if (!opens) quiet++
          else if (wider === undefined) needless++
        }
        expect(quiet).toBeGreaterThan(500 / SETS)
        // It may ask for the passkey where nothing opens, but seldom.
        expect(needless).toBeLessThan(400 / SETS)
      },
      30_000
    )
  })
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
  ])("refuses one with %s", (words, change) => {
    expect(problem(change)).toContain(words)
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
