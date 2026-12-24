import { takeOffers } from "@eido/schemas"
import type { GateAccessRules, GateAssistantAccess } from "@eido/schemas"
import { afterEach, describe, expect, it } from "vitest"
import { offeredTools } from "../assistant/tools"
import { propose } from "../intents"
import { OpensAccess } from "../owner-table"
import {
  auditRows,
  manifest,
  sample,
  setup,
  signedAccess,
  THINGS_OPS,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { accessHash, accessLayers, accessState, closeAccess } from "./layers"
import {
  signedAssistantAccess,
  signedPermissions,
} from "./old-settings.test-support"

// "Run without asking" was signed for each Things tool on its own, before there was one line for
// all to-dos. Until the owner has rules of their own, each tool does exactly what it did.

let s: Setup | undefined
afterEach(() => {
  s?.cleanup()
  s = undefined
})

const KINDS = {
  add: "things.add_todo",
  update: "things.update_todo",
  complete: "things.complete_todo",
  cancel: "things.cancel_todo",
} as const
type Kind = (typeof KINDS)[keyof typeof KINDS] | "things.schedule_todo"

function signed(tools: GateAssistantAccess["tools"], reversible = true): Setup {
  s = setup([
    manifest(
      "things",
      THINGS_OPS.map((operation) =>
        reversible
          ? { ...operation, reversibility: "reversible" as const }
          : operation
      )
    ),
  ])
  signedAssistantAccess(s.db, { tools })
  return s
}

const tool = (
  name: string,
  approval: "each" | "policy" | "auto" | undefined
) => ({
  name: `propose_things_${name}`,
  enabled: approval !== undefined,
  ...(approval === undefined ? {} : { approval }),
})

const change = (kind: Kind, id: string) =>
  sample(kind, kind === KINDS.add ? { title: "Call the lawyer" } : { id })

/** What becomes of one change now: it runs, it waits, or it is refused. */
function did(at: Setup, kind: Kind, extra = {}) {
  const result = propose(at.db, at.policy, {
    intent: change(kind, "t1"),
    origin: "reactive",
    party: "claude",
    ...extra,
  })
  return result.ok ? result.tier : result.code
}
const each = (at: Setup) =>
  Object.fromEntries(
    Object.entries(KINDS).map(([name, kind]) => [name, did(at, kind)])
  )

const close = (
  at: Setup,
  change: (rules: GateAccessRules) => GateAccessRules
) => {
  const layers = accessLayers(at.db)
  const rules = layers.at(-1)
  if (rules === undefined) throw new Error("no rules")
  closeAccess(at.db, { rules: change(rules), replaces: accessHash(layers) })
}
const without = (rules: GateAccessRules, thing: string): GateAccessRules => ({
  ...rules,
  lines: rules.lines.map((line) =>
    line.party === "claude" && line.thing === thing ? { ...line, act: 0 } : line
  ),
})

const MIXED = [
  tool("todo", "each"),
  tool("update", "auto"),
  tool("complete", "policy"),
  tool("cancel", "auto"),
]
const KEPT = {
  add: "approval",
  update: "auto",
  complete: "approval",
  cancel: "auto",
}

describe("a Things tool the owner signed to run without asking", () => {
  it("keeps running where others wait, and the others keep waiting", () => {
    const at = signed(MIXED)
    expect(each(at)).toEqual(KEPT)
    expect(accessState(at.db).carried).toEqual(
      new Map([
        [KINDS.update, 2],
        [KINDS.cancel, 2],
      ])
    )
  })

  it("keeps running where another tool is off, which stays refused", () => {
    const at = signed([tool("todo", undefined), tool("update", "auto")])
    expect(each(at)).toEqual({
      add: "closed",
      update: "auto",
      complete: "approval",
      cancel: "approval",
    })
  })

  it("asks where the owner had that kind wait, where Things cannot take it back, and for material that gave orders", () => {
    const held = signed([tool("update", "auto")])
    signedPermissions(held.db, {
      version: 1,
      tiers: { [KINDS.update]: "approval" },
    })
    expect(did(held, KINDS.update)).toBe("approval")
    held.cleanup()
    // This fixture cannot take a reschedule back.
    const oneWay = signed([tool("schedule", "auto")], false)
    expect(did(oneWay, "things.schedule_todo")).toBe("approval")
    oneWay.cleanup()
    const flagged = signed([tool("update", "auto")])
    expect(
      did(flagged, KINDS.update, { injection: { reasons: ["fence-tag"] } })
    ).toBe("approval")
  })

  it("does nothing for any other party", () => {
    const at = signed(MIXED)
    expect(did(at, KINDS.update, { party: "someone" })).toBe("closed")
  })

  it("is described to the assistant as one that runs, and the others as ones that wait", () => {
    const at = signed(MIXED)
    const offers = offeredTools(at.db, ["proposals"], {
      party: "claude",
      access: () => accessState(at.db),
    })
    expect(
      Object.fromEntries(
        offers.flatMap(({ tool: { name, proposes }, unasked }) =>
          proposes?.startsWith("things.") === true ? [[name, unasked]] : []
        )
      )
    ).toEqual({
      propose_things_todo: undefined,
      propose_things_schedule: undefined,
      propose_things_complete: undefined,
      propose_things_update: "runs",
      propose_things_cancel: "runs",
      propose_things_project: undefined,
    })
  })
})

describe("when that ends", () => {
  it("does not end because the owner closes something else", () => {
    const at = signed(MIXED)
    close(at, (rules) => without(rules, "area:calendar"))
    expect(each(at)).toEqual(KEPT)
  })

  it("invariant: ends without a passkey once the owner closes the to-do line", () => {
    const at = signed(MIXED)
    close(at, (rules) => without(rules, "area:todos"))
    expect(new Set(Object.values(each(at)))).toEqual(new Set(["closed"]))
  })

  it.each([
    ["asks from then on", MIXED, "approval"],
    // With one tool off the to-do line lets nothing be done, so it cannot be turned down further.
    [
      "stops",
      [tool("todo", undefined), tool("update", "auto"), tool("cancel", "each")],
      "closed",
    ],
  ] as const)(
    "invariant: %s once the owner says so, without a passkey, and no tap takes it back",
    (_, tools, now) => {
      const at = signed([...tools])
      expect(did(at, KINDS.update)).toBe("auto")
      const before = accessLayers(at.db)[0]
      if (before === undefined) throw new Error("no rules")
      close(at, (rules) => ({ ...rules, linesOnly: true }))
      expect(new Set(Object.values(each(at)))).toEqual(new Set([now]))
      expect(accessState(at.db).carried).toBeUndefined()
      expect(() => {
        close(at, () => before)
      }).toThrow(OpensAccess)
      close(at, (rules) => without(rules, "area:calendar"))
      expect(new Set(Object.values(each(at)))).toEqual(new Set([now]))
    }
  )

  it("stops for the one to-do a line closes, and goes on for the others", () => {
    const at = signed(MIXED)
    close(at, (rules) => ({
      ...rules,
      lines: [
        ...rules.lines,
        { party: "claude", thing: "item:todos:t1", act: 1 },
      ],
    }))
    expect(did(at, KINDS.update)).toBe("approval")
    expect(
      propose(at.db, at.policy, {
        intent: change(KINDS.update, "t2"),
        origin: "reactive",
        party: "claude",
      })
    ).toMatchObject({ tier: "auto" })
  })

  it("invariant: ends once the owner signs rules, and not because they took nothing on offer", () => {
    const signing = signed(MIXED)
    const first = accessLayers(signing.db)[0]
    if (first === undefined) throw new Error("no rules")
    signedAccess(signing.db, first)
    expect(each(signing)).toMatchObject({
      add: "approval",
      update: "approval",
    })
    expect(accessState(signing.db).carried).toBeUndefined()
    signing.cleanup()
    const answering = signed(MIXED)
    const before = each(answering)
    close(answering, (rules) =>
      takeOffers(rules, false, ["eido", "claude"], new Set())
    )
    expect(accessState(answering.db).chosen).toBe(true)
    expect(each(answering)).toEqual(before)
  })

  it("leaves each run in the log as one that asked nobody", () => {
    const at = signed(MIXED)
    each(at)
    expect(
      auditRows(at.db).filter((row) => row.action === "intent.remote_auto")
    ).toHaveLength(2)
  })
})
