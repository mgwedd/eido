import type { GateAccessGroup, GateAccessRules } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { controlTransaction } from "../control-checkpoint"
import { storeNarrowing } from "../narrowing"
import { OwnerTableInvalid } from "../owner-table"
import { guardedGate } from "./guarded.test-support"
import type { GuardedGate } from "./guarded.test-support"
import { accessHash, accessLayers, accessState, closeAccess } from "./layers"

// A line that could not do what it says is refused when it is saved, and never when it is read:
// rules stored before that was checked still load, and mean what they meant (ADR 0023).

let gate: GuardedGate
beforeEach(() => {
  gate = guardedGate()
})
afterEach(() => {
  gate.cleanup()
})

const person = (match: string): GateAccessGroup => ({
  id: "ada",
  kind: "person",
  name: "Ada",
  match: [match],
  about: "",
  areas: [],
})
const closing = (
  thing: string,
  match = "ada@example.com"
): GateAccessRules => ({
  edition: 1,
  dial: 0,
  groups: [person(match)],
  lines: [{ party: "claude", thing, act: 0 }],
})
const close = (rules: GateAccessRules) => {
  closeAccess(gate.db, { rules, replaces: accessHash(accessLayers(gate.db)) })
}

describe("rules with something new that would do nothing", () => {
  it.each<[string, GateAccessRules, RegExp]>([
    [
      "a person in the calendar",
      closing("group:calendar/ada"),
      /Ada can only be found in email and texts/,
    ],
    [
      "a number with no country code",
      closing("group:ada", "020 7946 0958"),
      /no country code/,
    ],
  ])("are refused with a reason: %s", (_, rules, reason) => {
    for (const save of [close, (one: GateAccessRules) => gate.open(one)]) {
      expect(() => save(rules)).toThrow(OwnerTableInvalid)
      expect(() => save(rules)).toThrow(reason)
    }
  })

  it("still load when they are stored, and other lines can be closed beside them", () => {
    const stored = closing("group:calendar/ada", "020 7946 0958")
    controlTransaction(gate.db, "narrowing", () => {
      storeNarrowing(gate.db, "access-rules", stored)
    })
    expect(accessState(gate.db).verified).toBe(true)
    close({
      ...stored,
      lines: [
        ...stored.lines,
        { party: "claude", thing: "area:email", act: 0 },
      ],
    })
    expect(accessLayers(gate.db).at(-1)?.lines).toHaveLength(2)
  })
})
