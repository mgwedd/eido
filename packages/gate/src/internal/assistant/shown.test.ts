import { HIDDEN } from "@eido/schemas"
import type {
  AccessArea,
  AccessHide,
  GateAccessGroup,
  GateAccessRules,
} from "@eido/schemas"
import { afterEach, describe, expect, it } from "vitest"
import { setup, signedAccess } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { contextOf } from "./rules.test-support"
import {
  datedFirst,
  datesIn,
  flagged,
  listed,
  readings,
  showItem,
} from "./shown"

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

function access(see: number, hide: AccessHide[] = [], extra?: GateAccessRules) {
  current?.cleanup()
  current = setup()
  signedAccess(
    current.db,
    extra ?? {
      lines: [{ party: "claude", thing: "area:todos", see, hide }],
    }
  )
  return contextOf(current)
}

const show = (...args: Parameters<typeof access>) =>
  showItem(access(...args), "todos", { id: "t1", values: ["Buy stamps"] })

describe("showItem", () => {
  it("gives more as the line opens, from nothing to every word", () => {
    expect(show(0)).toBe("nothing")
    expect(show(10)).toBe("count")
    expect(show(20)).toMatchObject({ about: false, every: false })
    expect(show(21)).toMatchObject({ about: true, every: false })
    expect(show(95)).toMatchObject({ about: true, every: false })
    expect(show(96)).toMatchObject({ about: true, every: true })
  })

  it("keeps a private item back whole, and shows it where private subjects are shown", () => {
    const item = (hide: AccessHide[], text: string) =>
      showItem(access(100, hide), "todos", { values: ["Errand", text] })
    for (const text of ["Therapy session", "ther\u200Bapy", "\uff34herapy"]) {
      expect(item(["sensitive"], text), text).toBe("withheld")
      expect(item([], text)).toMatchObject({ about: true })
    }
  })

  it("keeps the owner's own spelling when nothing in a text is hidden", () => {
    const shown = show(100, ["amounts"])
    if (typeof shown === "string") throw new Error(shown)
    expect(shown.text("\uff21da\u200B")).toBe("\uff21da\u200B")
    expect(shown.text("Pay $40 to Ada")).toBe(`Pay ${HIDDEN} to Ada`)
  })

  it("hides dates only where the owner hides when", () => {
    const at = (hide: AccessHide[]) => {
      const shown = show(100, hide)
      if (typeof shown === "string") throw new Error(shown)
      return [shown.when("2026-12-24"), shown.when(null)]
    }
    expect(at([])).toEqual(["2026-12-24", null])
    expect(at(["when"])).toEqual([HIDDEN, null])
  })

  it("goes by a line for the one item", () => {
    const lines = [
      { party: "claude", thing: "area:todos", see: 100, hide: [] },
      { party: "claude", thing: "item:todos:t1", see: 0, hide: [] },
    ]
    const context = access(0, [], { edition: 1, dial: 0, groups: [], lines })
    const at = (id: string) =>
      showItem(context, "todos", { id, values: ["Buy stamps"] })
    expect(at("t1")).toBe("nothing")
    expect(at("t2")).toMatchObject({ every: true })
  })
})

describe("dates", () => {
  const group = (
    id: string,
    kind: GateAccessGroup["kind"],
    areas: AccessArea[] = []
  ): GateAccessGroup => ({
    id,
    kind,
    name: id,
    match:
      kind === "topic" ? [] : [kind === "sender" ? "new" : "ada@example.com"],
    about: "",
    areas,
  })
  const line = (thing: string, see: number, hide: AccessHide[] = []) => ({
    party: "claude",
    thing,
    see,
    hide,
  })
  const at = (...lines: GateAccessRules["lines"]) =>
    access(0, [], {
      edition: 1,
      dial: 0,
      groups: [
        group("ada", "person"),
        group("beds", "topic", ["calendar"]),
        group("new", "sender"),
      ],
      lines,
    })

  it("are given of all, of some or of none, and what is closed does not count", () => {
    const all = line("area:calendar", 80)
    const context = (...lines: GateAccessRules["lines"]) =>
      datesIn(at(...lines), "calendar")
    expect(context(all)).toBe("all")
    expect(context(line("area:calendar", 11))).toBe("all")
    expect(context(line("area:calendar", 10))).toBe("none")
    expect(context(line("area:calendar", 80, ["when"]))).toBe("none")
    expect(context(all, line("item:calendar:e1", 80, ["when"]))).toBe("some")
    // Nobody judges what an event is about, so a line for a topic closes them all.
    expect(context(all, line("group:beds", 10))).toBe("none")
    expect(context(all, line("item:calendar:e1", 0))).toBe("all")
    expect(context(all, line("item:email:e1", 80, ["when"]))).toBe("all")
  })

  it("go by a line for someone only where an item has a sender", () => {
    const lines = [
      line("area:calendar", 80),
      line("area:email", 80),
      line("group:ada", 80, ["when"]),
    ]
    expect(datesIn(at(...lines), "calendar")).toBe("all")
    expect(datesIn(at(...lines), "email")).toBe("some")
    expect(readings(at(...lines), "email")).toHaveLength(3)
    // An event with guests may be anyone's.
    const strangers = [
      line("area:calendar", 80),
      line("group:new", 80, ["when"]),
    ]
    expect(datesIn(at(...strangers), "calendar")).toBe("some")
    expect(datesIn(at(line("area:todos", 80), ...strangers), "todos")).toBe(
      "all"
    )
  })

  it("invariant: come first, and what has none comes last in an order that is not the one it had", () => {
    const even = (n: number) => n % 2 === 0
    const first = (items: number[]) => datedFirst(items, even, String)
    const some = Array.from({ length: 20 }, (_, i) => i)
    const once = first(some)
    expect(once.slice(0, 10)).toEqual(some.filter(even))
    expect(once.slice(10)).not.toEqual(some.filter((n) => !even(n)))
    expect(new Set(once)).toEqual(new Set(some))
    // Whatever order they come in: it goes by the item alone.
    expect(first([...some].reverse()).slice(10)).toEqual(once.slice(10))
  })
})

describe("flagged and listed", () => {
  it("flags a text on one of the owner's private subjects, and no other", () => {
    const context = access(100)
    expect(flagged(context, ["Buy stamps", "Call the doctor"])).toBe(true)
    expect(flagged(context, ["Buy stamps", ""])).toBe(false)
  })

  it("counts what may only be counted, says how many did not fit, and tells of nothing closed", () => {
    expect(
      listed([{ a: 1 }, "nothing", "count", { a: 2 }, "count", { a: 3 }], 2)
    ).toEqual({ items: [{ a: 1 }, { a: 2 }], onlyCounted: 2, truncated: 1 })
    expect(listed(["nothing"], 2)).toEqual({ items: [] })
  })
})
