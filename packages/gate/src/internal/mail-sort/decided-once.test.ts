import type * as Schemas from "@eido/schemas"
import type { GateAccessRules } from "@eido/schemas"
import { afterEach, describe, expect, it, vi } from "vitest"
import { decideStep } from "../decisions/places"
import { stepRules } from "../decisions/step-rules"
import { readIntent, verifiedIntent } from "../execution-record"
import { signedAccess } from "../test-fixtures"
import {
  approved,
  ids,
  proposed,
  RECEIPTS,
  SENDER,
  statusOf,
  twoGroups,
  world,
} from "./sort-world.test-support"
import type { World } from "./sort-world.test-support"

// How often the owner's rules are held against the senders of a list: `groupsOf` is what costs, for
// each sender every address in the rules.
const matched = vi.hoisted(() => ({ times: 0 }))
vi.mock("@eido/schemas", async (original) => {
  const actual = await original<typeof Schemas>()
  return {
    ...actual,
    groupsOf: (...args: Parameters<typeof actual.groupsOf>) => {
      matched.times++
      return actual.groupsOf(...args)
    },
  }
})

const worlds: World[] = []
const open = (size: number, chunk?: number): World => {
  const w = world(size, chunk)
  worlds.push(w)
  return w
}
afterEach(() => {
  for (const w of worlds.splice(0)) w.s.cleanup()
})

/** Eido may only look at mail from these people. */
const closedTo = (
  ...people: { id: string; match: string[] }[]
): Partial<GateAccessRules> => ({
  groups: people.map((person) => ({ ...SENDER, ...person })),
  lines: people.map(({ id }) => ({
    party: "eido",
    thing: `group:${id}`,
    act: 0,
  })),
})
const stranger = { id: "stranger", match: ["nobody@example.org"] }

describe("the rules over the senders of a list", () => {
  it("are worked out once for a batch, however many chunks it has", async () => {
    const w = open(60, 10)
    signedAccess(w.db, closedTo(stranger))
    matched.times = 0
    const id = proposed(w, twoGroups(60))
    // Seven senders, each once with topics left out and once as guessed.
    expect(matched.times).toBe(14)
    w.approve(id)
    const sorts = w.gate()
    expect(await sorts.execute(id)).toMatchObject({ result: { done: 60 } })
    expect(w.box.calls.apply).toHaveLength(6)
    expect(matched.times).toBe(14)
  })

  it("hold for the next chunk when they close halfway, also through who a line is about", async () => {
    const w = open(45, 10)
    signedAccess(w.db, closedTo(stranger))
    const id = approved(w, twoGroups(45, 5))
    let applied = 0
    w.box.at = (step) => {
      if (step !== "applied" || ++applied !== 2) return
      // The same line about the same person, who has one more address now.
      signedAccess(
        w.db,
        closedTo({
          ...stranger,
          match: [...stranger.match, "sender3@example.com"],
        })
      )
    }
    const sorts = w.gate()
    expect(await sorts.execute(id)).toMatchObject({
      result: { done: 20, skipped: { stopped: 20 }, ended: "closed" },
    })
    expect(w.box.calls.apply).toHaveLength(2)
    expect(statusOf(sorts, id).endedBy).toBe("rules")
  })

  it("are another answer for another list, another party and other rules", () => {
    const w = open(14)
    const group = (from: number, to: number) => [
      { name: "A", ids: ids(from, to), change: RECEIPTS },
    ]
    signedAccess(w.db, closedTo(stranger))
    const intentOf = (id: string) => {
      const stored = readIntent(w.db, id)
      const intent = stored && verifiedIntent(stored)
      if (intent === undefined) throw new Error("no intent")
      return intent
    }
    // m0 to m2 are from senders 0 to 2, and m3 is from sender 3.
    const without = intentOf(proposed(w, group(0, 3)))
    const withThem = intentOf(proposed(w, group(0, 4)))
    const act = (intent: typeof without, party = "eido") =>
      decideStep(stepRules(w.db), party, intent).act
    expect(act(withThem)).toBeGreaterThan(0)
    signedAccess(
      w.db,
      closedTo({ id: "sender3", match: ["sender3@example.com"] })
    )
    expect(act(withThem)).toBe(0)
    expect(act(without)).toBeGreaterThan(0)
    signedAccess(w.db, {
      groups: [SENDER],
      lines: [{ party: "claude", thing: "group:sender3", act: 0 }],
    })
    expect(act(withThem)).toBeGreaterThan(0)
    expect(act(withThem, "claude")).toBe(0)
  })
})
