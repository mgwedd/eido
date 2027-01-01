import type { DatabaseSync } from "node:sqlite"
import { ACCESS_HIDES, takeOffers } from "@eido/schemas"
import type { GateAccessLine, GateAccessRules } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { openControlDb } from "../control-db"
import { decideStep, todosLine } from "../decisions/places"
import { stepRules } from "../decisions/step-rules"
import { sample } from "../test-fixtures"
import { accessHash, accessLayers, accessState, closeAccess } from "./layers"
import { signedAssistantAccess } from "./old-settings.test-support"

// The ways the owner could have set the six Things tools, against every way to close something about
// to-dos without a passkey.

const TOOLS = [
  ["todo", "things.add_todo"],
  ["project", "things.add_project"],
  ["update", "things.update_todo"],
  ["schedule", "things.schedule_todo"],
  ["complete", "things.complete_todo"],
  ["cancel", "things.cancel_todo"],
] as const
/** One change of each kind, in the order of `TOOLS`. */
const CHANGES = TOOLS.map(([, kind]) =>
  sample(
    kind,
    kind === "things.add_todo" || kind === "things.add_project"
      ? { title: "Water the seedlings" }
      : { id: "t1" }
  )
)
const TIERS = [undefined, "each", "auto"] as const

type Tiers = readonly (typeof TIERS)[number][]

/**
 * All six tools alike, and each of them set apart from five alike. What the first rules make of the
 * tools is each one's own tier and the least of them, so this holds every tool to its own kind at
 * every tier, above, below and level with the rest.
 */
const settings = (): { tiers: Tiers; whole: boolean }[] =>
  TIERS.flatMap((rest, at) => [
    { tiers: TOOLS.map(() => rest), whole: true },
    ...TIERS.filter((tier) => tier !== rest).flatMap((tier, step) =>
      TOOLS.map((_, apart) => ({
        tiers: TOOLS.map((_, index) => (index === apart ? tier : rest)),
        // A closing does not look at which tool it was, so one tool of six meets every closing.
        whole: apart === at * 2 + step,
      }))
    ),
  ])

const todos = (
  rules: GateAccessRules,
  change: (line: GateAccessLine) => GateAccessLine | undefined
): GateAccessRules => ({
  ...rules,
  lines: rules.lines.flatMap((line) =>
    line.party === "claude" && line.thing === "area:todos"
      ? (change(line) ?? [])
      : line
  ),
})

/** Every way to close something about to-dos without a passkey. */
const CLOSINGS: Record<string, (rules: GateAccessRules) => GateAccessRules> = {
  "closes the area": (rules) =>
    todos(rules, (line) => ({
      ...line,
      see: 0,
      hide: [...ACCESS_HIDES],
      act: 0,
    })),
  "lets it do one step less": (rules) =>
    todos(rules, (line) => ({
      ...line,
      act: line.act === 2 ? 1 : 0,
    })),
  "lets it do nothing": (rules) =>
    todos(rules, (line) => ({ ...line, act: 0 })),
  "shows it less": (rules) => todos(rules, (line) => ({ ...line, see: 0 })),
  "takes the line away": (rules) => todos(rules, () => undefined),
  "turns the dial to nothing": (rules) => ({ ...rules, dial: 0 }),
  "says so": (rules) => ({ ...rules, linesOnly: true }),
}

/** The kinds that run without asking for the assistant now. */
const running = (db: DatabaseSync): string[] => {
  const rules = stepRules(db)
  return CHANGES.filter(
    (change) => decideStep(rules, "claude", change).act === 2
  ).map(({ kind }) => kind)
}

describe("however the six Things tools were set", () => {
  it("invariant: ends what they let run once the owner closes anything about to-dos", () => {
    const still: string[] = []
    const db = openControlDb(":memory:")
    const closings = Object.entries(CLOSINGS)
    for (const [at, { tiers, whole }] of settings().entries()) {
      signedAssistantAccess(db, {
        tools: [
          // A reading tool off leaves nothing to see, so the line may be as closed as it gets.
          { name: "things_list", enabled: at % 2 === 0 },
          ...TOOLS.map(([name], index) => ({
            name: `propose_things_${name}`,
            enabled: tiers[index] !== undefined,
            ...(tiers[index] === undefined ? {} : { approval: tiers[index] }),
          })),
        ],
      })
      expect(running(db)).toEqual(
        TOOLS.flatMap(([, kind], index) =>
          tiers[index] === "auto" ? kind : []
        )
      )
      const first = accessLayers(db).at(-1)
      if (first === undefined) throw new Error("no rules")
      for (const [name, how] of closings.filter(
        (_, index) => whole || index === at % closings.length
      )) {
        db.exec("SAVEPOINT closing")
        const put = (next: GateAccessRules) => {
          closeAccess(db, {
            rules: next,
            replaces: accessHash(accessLayers(db)),
          })
        }
        // The dial of the first rules is closed already. Taking nothing from the defaults moves it.
        const from: GateAccessRules =
          name === "turns the dial to nothing"
            ? takeOffers(first, false, ["eido", "claude"], new Set())
            : first
        if (from !== first) {
          put(from)
          if (tiers.includes("auto")) expect(running(db)).not.toEqual([])
        }
        put(how(from))
        // Where every tool ran, the line itself says so, and the line is what the owner sees.
        const says = todosLine(how(from))?.act === 2 ? TOOLS.length : 0
        if (
          accessState(db).carried !== undefined ||
          running(db).length !== says
        )
          still.push(`${name}: ${tiers.join(" ")}`)
        db.exec("ROLLBACK TO closing; RELEASE closing")
      }
    }
    db.close()
    expect(still).toEqual([])
    // About a second, and several on a busy runner.
  }, 20_000)
})
