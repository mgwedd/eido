import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import type { GateAccessLine, GateAccessRules } from "../generated/types"
import {
  accessChanges,
  accessRulesProblem,
  decide,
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

const boats = {
  id: "boats",
  kind: "topic" as const,
  name: "Boats",
  match: [],
  about: "sailing",
  areas: ["email", "docs"] as const,
}
const yard = {
  id: "yard",
  kind: "company" as const,
  name: "Harbor Yachts",
  match: ["yard.example"],
  about: "",
  areas: [],
}
const kai = { ...yard, id: "kai", kind: "person" as const, name: "Kai" }

const known = {
  ...yard,
  id: "known",
  kind: "sender" as const,
  name: "Any business",
  match: ["written-business"],
}
const strangers = { ...known, id: "strangers", match: ["new"] }

const rules = (lines: GateAccessLine[], dial = 3): GateAccessRules => ({
  edition: 1,
  dial,
  groups: [{ ...boats, areas: [...boats.areas] }, yard, kai, known, strangers],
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
    line("group:yard", { see: 100, hide: [], act: 2 }),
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
    expect(decide([drawn], at([["yard", 100]]), "claude")).toMatchObject({
      see: 100,
      act: 2,
      readFrom: "group:yard",
      actFrom: "group:yard",
    })
  })

  it("takes one item's line over the company's", () => {
    expect(
      decide([drawn], at([["yard", 100]], "email", "m1"), "claude")
    ).toMatchObject({ see: 0, act: 2, readFrom: "item:email:m1" })
  })

  it("gives the more private of two lines that are equally close, half by half", () => {
    const both = rules([
      line("group:yard", { see: 100, hide: ["amounts"], act: 2 }),
      line("group:kai", { see: 45, hide: ["people"], act: 1 }),
    ])
    expect(
      levelOf(
        decide(
          [both],
          at([
            ["yard", 100],
            ["kai", 100],
          ]),
          "claude"
        )
      )
    ).toEqual({ see: 45, hide: ["amounts", "people"], act: 1 })
  })

  it("counts a company that names areas only there, and one that names none everywhere", () => {
    const drawn = rules([line("group:yard", { act: 2 })], 0)
    const mail = {
      ...drawn,
      groups: drawn.groups.map((group) =>
        group.id === "yard" ? { ...group, areas: ["email" as const] } : group
      ),
    }
    const act = (one: GateAccessRules, area: "email" | "todos") =>
      decide([one], { area, groups: [{ id: "yard", sure: 100 }] }, "claude").act
    expect([act(drawn, "email"), act(drawn, "todos")]).toEqual([2, 2])
    expect([act(mail, "email"), act(mail, "todos")]).toEqual([2, 0])
    expect(opensAccess([mail], [drawn], ["claude"])).toBe(true)
    expect(opensAccess([drawn], [mail], ["claude"])).toBe(false)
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
    line("group:boats", { see: 20, hide: [] }),
    line("group:known", { see: 45, hide: [] }),
    line("group:boats+known", { see: 100, hide: [] }),
    line("group:kai", { see: 5, hide: [] }),
  ])
  const see = (groups: [string, number][]) =>
    decide([drawn], at(groups), "claude").see

  it("takes a topic from a kind of sender over either alone", () => {
    expect(
      see([
        ["boats", 90],
        ["known", 100],
      ])
    ).toBe(100)
    expect(see([["boats", 90]])).toBe(20)
    expect(see([["known", 100]])).toBe(45)
  })

  it("does not open it on a weak guess at the topic", () => {
    expect(
      see([
        ["boats", 55],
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
        ["boats", 90],
      ])
    ).toBe(5)
  })

  it("takes a group's line for one area there, and its general one elsewhere", () => {
    const split = rules([
      line("group:yard", { see: 100, hide: [] }),
      line("group:email/yard", { see: 20, hide: [] }),
    ])
    const yardIn = (area: AccessPlace["area"]) =>
      decide([split], at([["yard", 100]], area), "claude").see
    expect([yardIn("email"), yardIn("docs")]).toEqual([20, 100])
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
    line("group:boats", { see: 100, hide: ["numbers"], act: 2 }),
  ])
  const closed = rules([line("group:boats", { see: 0, hide: [], act: 0 })])

  it("opens only on a strong guess", () => {
    expect(decide([open], at([["boats", 70]]), "claude").see).toBe(100)
    expect(decide([open], at([["boats", 69]]), "claude").see).toBe(45)
  })

  it("closes on a fair one", () => {
    expect(decide([closed], at([["boats", 40]]), "claude").see).toBe(0)
    expect(decide([closed], at([["boats", 39]]), "claude").see).toBe(45)
  })

  it("counts only in the areas it names", () => {
    expect(decide([open], at([["boats", 99]], "money"), "claude").see).toBe(25)
  })

  it("invariant: never lets a step go without asking, and can hold one back", () => {
    expect(decide([open], at([["boats", 100]]), "claude").act).toBe(1)
    expect(decide([closed], at([["boats", 100]]), "claude").act).toBe(0)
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
      ["area:email", "group:boats", "group:yard", "group:kai", "item:email:m1"]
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
        ["boats", next(101)],
        ...(next(2) === 0 ? [["yard", 100] as [string, number]] : []),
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
      const others = place.groups.filter((group) => group.id !== "boats")
      const without = decide([drawn], { ...place, groups: others }, "claude")
      const with_ = decide(
        [drawn],
        { ...place, groups: [...others, { id: "boats", sure: next(70) }] },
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
      "899aeabd27d5a924701369af7e64701c1607e787a218b2e57a803cd422424013",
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
    const drawn = rules([line("group:yard", { see: 25, hide: [], act: 1 })], 0)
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
    const drawn = rules([line("group:boats", { see: 100, hide: [] })], 0)
    expect(widest([drawn], "money", "claude").see).toBe(0)
  })
})

describe("accessChanges", () => {
  const parties = ["claude", "eido"]

  it("says nothing changed when nothing did", () => {
    expect(accessChanges([rules([])], [rules([])], parties)).toEqual([])
  })

  it("names what a line opens, and that it is wider", () => {
    const after = rules([line("group:yard", { see: 100, hide: [] })])
    const changes = accessChanges([rules([])], [after], parties)
    expect(new Set(changes.map((change) => change.thing))).toEqual(
      new Set(["group:yard"])
    )
    expect(changes.find((change) => change.area === "money")).toMatchObject({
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

describe("invariant: a change that opens anything anywhere is called wider", () => {
  const parties = ["claude"]

  it("sees what a line held back beside another group", () => {
    // Kai's line says what the area says, so alone it changes nothing.
    const both = rules([
      line("area:email", { see: 45, hide: [] }),
      line("group:kai", { see: 45, hide: [] }),
      line("group:yard", { see: 100, hide: [] }),
    ])
    const one = rules(both.lines.filter((l) => l.thing !== "group:kai"))
    expect(opensAccess([both], [one], parties)).toBe(true)
  })

  it("does not count a rule that is moved to fewer of the same items", () => {
    const wide = rules([line("group:boats", { see: 100, hide: [] })])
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
    expect(to("group:boats+known")).toBe(false)
    expect(to("group:email/boats")).toBe(false)
    // Closer than the kind of sender now, so it lets through what that one held back.
    expect(
      to("group:boats+known", line("group:known", { see: 0, hide: [] }))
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
    expect(opensAccess([rules([])], [{ ...other, lines: [] }], parties)).toBe(
      false
    )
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
      "group:boats",
      "group:yard",
      "group:email/yard",
      "group:kai",
      "group:known",
      "group:strangers",
      "group:boats+known",
      "group:boats+kai",
      "group:email/boats+strangers",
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
      ["yard"],
      ["kai"],
      ["yard", "known"],
      ["kai", "known"],
      ["kai", "strangers"],
      ["known"],
      ["strangers"],
      ["yard", "kai", "known"],
    ]
    const places = [0, 55, 100].flatMap((sure) =>
      senders.flatMap((people) =>
        [undefined, "m1", "m2"].map((item) =>
          at(
            [
              ["boats", sure],
              ...people.map((id): [string, number] => [id, 100]),
            ],
            "email",
            item
          )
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
    ["listed twice", { groups: [yard, yard] }],
    ["no area", { groups: [{ ...yard, kind: "topic" as const }] }],
    ["no address", { groups: [{ ...yard, match: [] }] }],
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
    ["not a topic", { lines: [line("group:yard+kai", { act: 1 })] }],
    ["does not know", { groups: [{ ...known, match: ["vip"] }] }],
  ])("refuses one with %s", (words, change) => {
    expect(problem(change)).toContain(words)
  })
})
