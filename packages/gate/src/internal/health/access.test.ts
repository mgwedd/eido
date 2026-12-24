import { SUGGESTED_DIAL } from "@eido/schemas"
import type { Fact, GateAccessRules } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { guardedGate } from "../access/guarded.test-support"
import type { GuardedGate } from "../access/guarded.test-support"
import { accessHash, accessLayers, closeAccess } from "../access/layers"
import { accessFacts } from "./access"

let gate: GuardedGate
beforeEach(() => {
  gate = guardedGate()
})
afterEach(() => {
  gate.cleanup()
})

const codes = (facts: readonly Fact[]) =>
  Object.fromEntries(facts.map(({ check, code }) => [check, code]))
const read = (assistant = true) => codes(accessFacts(gate.db, assistant))

const rules = (more: Partial<GateAccessRules> = {}): GateAccessRules => ({
  edition: 1,
  dial: 0,
  groups: [],
  lines: [],
  ...more,
})
const todos = (act: 0 | 1 | 2): GateAccessRules["lines"][number] => ({
  party: "claude",
  thing: "area:todos",
  see: 100,
  hide: [],
  act,
})

describe("accessFacts", () => {
  it("asks for a look at the suggestions until the owner signed rules", () => {
    expect(read()).toMatchObject({
      "access.defaults": "waiting",
      "claude.tools": "suggested",
    })
    gate.open(rules({ dial: SUGGESTED_DIAL }))
    expect(read()).toMatchObject({
      "access.defaults": "signed",
      "claude.tools": "chosen",
    })
  })

  it("asks nothing while nobody outside the Mac is connected, but knows rules signed before", () => {
    expect(read(false)).toEqual({ "access.defaults": "nobody" })
    gate.open(rules({ lines: [todos(1)] }))
    expect(read(false)).toEqual({
      "access.defaults": "signed",
      "claude.tools": "chosen",
    })
  })

  it("says when the rules leave Claude nothing, in any area or for anyone", () => {
    gate.open(rules())
    expect(read()["claude.tools"]).toBe("none")
    const harbor = {
      id: "harbor",
      kind: "company" as const,
      name: "Harbor",
      match: ["harbor.example"],
      about: "",
      areas: ["email" as const],
    }
    gate.open(
      rules({
        groups: [harbor],
        lines: [
          { party: "claude", thing: "group:harbor", see: 45, hide: [], act: 0 },
        ],
      })
    )
    expect(read()["claude.tools"]).toBe("chosen")
  })

  it("says that Claude's to-do changes run only while the rules in force let every one", () => {
    gate.open(rules({ lines: [todos(1)] }))
    expect(read()["things.claude"]).toBe("asks")
    gate.open(rules({ lines: [todos(2)] }))
    expect(read()["things.claude"]).toBe("runs")
    closeAccess(gate.db, {
      rules: rules({ lines: [todos(1)] }),
      replaces: accessHash(accessLayers(gate.db)),
    })
    expect(read()["things.claude"]).toBe("asks")
  })

  it("says nothing of Claude when the rules do not verify", () => {
    gate.open(rules({ lines: [todos(2)] }))
    gate.db.exec("UPDATE approved_access_rules SET payload_hash = 'x'")
    expect(read()).toEqual({ "access.defaults": "unsigned" })
  })
})
