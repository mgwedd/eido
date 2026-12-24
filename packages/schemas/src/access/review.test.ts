import { describe, expect, it } from "vitest"
import type { GateAccessRules } from "../generated/types"
import { decide, opensAccess } from "./decide"
import { ACCESS_AREAS } from "./model"
import { accessOffers, takeOffers } from "./review"

const parties = ["claude", "eido"]
const today: GateAccessRules = {
  edition: 1,
  dial: 0,
  groups: [
    {
      id: "greenhouse",
      kind: "company",
      name: "Greenhouse Supply",
      match: ["greenhouse.example"],
      about: "",
      areas: ["email"],
    },
  ],
  lines: [
    {
      party: "claude",
      thing: "area:todos",
      see: 100,
      hide: ["numbers", "sensitive", "contact"],
      act: 1,
    },
    { party: "claude", thing: "area:email", see: 0, hide: [], act: 2 },
    { party: "claude", thing: "group:greenhouse", act: 1 },
    { party: "eido", thing: "area:docs", act: 1 },
  ],
}
const level = (rules: GateAccessRules, area: (typeof ACCESS_AREAS)[number]) => {
  const { see, hide, act } = decide([rules], { area, groups: [] }, "claude")
  return { see, hide, act }
}
const ids = (rules: GateAccessRules, chosen: boolean) =>
  accessOffers(rules, chosen, parties).map((offer) => offer.id)

describe("accessOffers", () => {
  it("lists each area the suggested setting opens, with what it is today", () => {
    expect(ids(today, false)).toEqual([
      "claude email",
      "claude texts",
      "claude money",
      "claude docs",
      "claude calendar",
      "claude todos",
    ])
    expect(accessOffers(today, false, parties)[0]).toMatchObject({
      before: { see: 0, act: 2 },
      after: { see: 45, act: 2 },
    })
  })

  it("lists nothing once the owner chose under the newest edition", () => {
    expect(ids({ ...today, dial: 4 }, true)).toEqual([])
  })
})

describe("takeOffers", () => {
  it("invariant: changes nothing for anyone when nothing is picked", () => {
    const kept = takeOffers(today, false, parties, new Set())
    for (const area of ACCESS_AREAS)
      expect(level(kept, area), area).toEqual(level(today, area))
    expect(opensAccess([today], [kept], parties)).toBe(false)
    expect(ids(kept, true)).toEqual([])
  })

  it("invariant: opens what was picked and nothing else", () => {
    const next = takeOffers(today, false, parties, new Set(["claude docs"]))
    expect(level(next, "docs")).toEqual({
      see: 45,
      hide: ["numbers", "sensitive", "contact", "amounts"],
      act: 0,
    })
    for (const area of ACCESS_AREAS)
      if (area !== "docs")
        expect(level(next, area), area).toEqual(level(today, area))
  })

  it("keeps what is wider today than the default, and every line for someone", () => {
    const next = takeOffers(today, false, parties, new Set(ids(today, false)))
    expect(level(next, "email")).toMatchObject({ see: 45, act: 2 })
    expect(next.lines).toContainEqual(today.lines[2])
    expect(next.lines).toContainEqual(today.lines[3])
    expect(next.dial).toBe(3)
  })

  it("ignores a pick that is not on the list", () => {
    expect(takeOffers(today, false, parties, new Set(["scout money"]))).toEqual(
      takeOffers(today, false, parties, new Set())
    )
  })
})
