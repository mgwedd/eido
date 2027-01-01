import { describe, expect, it, vi } from "vitest"
import type { GateAccessLine, GateAccessRules } from "../generated/types"
import { decide, opensAccess } from "./decide"
import { ACCESS_AREAS } from "./model"
import type * as Model from "./model"
import { accessOffers, takeOffers } from "./review"

// What the owner meets when defaults newer than the ones they answered arrive. The third edition
// here is made up and exists in this file only: at every setting it gives the assistant all of the
// documents, less of the calendar, and the rest as before.
vi.mock("./model", async (importOriginal) => {
  const model = await importOriginal<typeof Model>()
  const second = model.ACCESS_EDITIONS[1] ?? []
  const third = second.map((tick): Model.DialTick => {
    const claude = tick.parties["claude"]
    if (claude === undefined) return tick
    return {
      ...tick,
      parties: {
        ...tick.parties,
        claude: {
          ...claude,
          docs: { see: 100, hide: ["numbers"], act: 0 },
          calendar: { ...claude.calendar, see: 5 },
        },
      },
    }
  })
  const editions = [...model.ACCESS_EDITIONS, third]
  return {
    ...model,
    ACCESS_EDITIONS: editions,
    LATEST_EDITION: editions.length,
    dialLevel: (
      rules: Pick<GateAccessRules, "edition" | "dial">,
      area: (typeof ACCESS_AREAS)[number],
      party: string
    ) =>
      rules.edition === editions.length && party !== "eido"
        ? (third[rules.dial]?.parties[party]?.[area] ?? model.NO_ACCESS)
        : model.dialLevel(rules, area, party),
  }
})

const parties = ["claude", "apple", "eido"]
const NOTHING_IN = (area: (typeof ACCESS_AREAS)[number]): GateAccessLine => ({
  party: "claude",
  thing: `area:${area}`,
  see: 0,
  hide: [],
  act: 0,
})
/** What "Keep as is" left under the second edition, for an owner who had only to-dos open. */
const kept: GateAccessRules = {
  edition: 2,
  dial: 3,
  groups: [],
  lines: [
    ...(["email", "texts", "money", "docs", "calendar"] as const).map(
      NOTHING_IN
    ),
    { party: "claude", thing: "area:todos", see: 100, hide: [], act: 1 },
  ],
}
const levels = (rules: GateAccessRules) =>
  parties.flatMap((party) =>
    ACCESS_AREAS.map((area) => {
      const { see, hide, act } = decide([rules], { area, groups: [] }, party)
      return [party, area, see, hide, act]
    })
  )

describe("an edition newer than the one the owner answered", () => {
  it("offers again what it gives more of, though the owner kept that as it was, and nothing else", () => {
    expect(accessOffers(kept, true, parties)).toMatchObject([
      { id: "claude docs", before: { see: 0 }, after: { see: 100 } },
    ])
  })

  it("invariant: says which offers would set a line of the owner's aside", () => {
    const aside = (rules: GateAccessRules) =>
      accessOffers(rules, true, parties).map(({ id, setsAside }) => [
        id,
        setsAside,
      ])
    expect(aside(kept)).toEqual([["claude docs", true]])
    // With no line there, the newer default is all that is new.
    const lines = kept.lines.filter((line) => line.thing !== "area:docs")
    expect(aside({ ...kept, lines })).toEqual([["claude docs", false]])
  })

  it("invariant: opens nothing when the owner takes nothing, and is not offered again", () => {
    const next = takeOffers(kept, true, parties, new Set())
    expect(next.edition).toBe(3)
    expect(levels(next)).toEqual(levels(kept))
    expect(opensAccess([kept], [next], parties)).toBe(false)
    expect(accessOffers(next, true, parties)).toEqual([])
  })

  it("invariant: a line that sets a part of an area keeps the rest from opening", () => {
    const partly: GateAccessRules = {
      ...kept,
      lines: [{ party: "claude", thing: "area:docs", act: 0 }],
    }
    const next = takeOffers(partly, true, parties, new Set())
    expect(levels(next)).toEqual(levels(partly))
    expect(opensAccess([partly], [next], parties)).toBe(false)
  })

  it("invariant: opens only what was picked", () => {
    const next = takeOffers(kept, true, parties, new Set(["claude docs"]))
    const changed = levels(next).filter(
      (level, index) =>
        JSON.stringify(level) !== JSON.stringify(levels(kept)[index])
    )
    expect(changed).toEqual([["claude", "docs", 100, ["numbers"], 0]])
  })

  it("does not narrow what it gives less of", () => {
    const open: GateAccessRules = { ...kept, dial: 5, lines: [] }
    expect(accessOffers(open, true, parties)).toEqual([])
    expect(levels(takeOffers(open, true, parties, new Set()))).toEqual(
      levels(open)
    )
  })
})
