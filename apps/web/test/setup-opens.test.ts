import { FEATURES, type SetupAction, type SetupFeature } from "@eido/schemas"
import { describe, expect, test } from "vitest"
import { CONNECTOR_CATALOG } from "../lib/connectors"
import { isThingKind, THINGS } from "../lib/things"

// The setup's declarations name the card a step or a fix opens as plain text, so nothing but this
// notices when a card is renamed or stops reading what it is given.

const features: readonly SetupFeature[] = FEATURES
type Open = Extract<SetupAction, { kind: "open" }>

const opens = features.flatMap((feature) => {
  const actions: [string, SetupAction | undefined][] = [
    ...feature.steps.map(({ id, action }): [string, SetupAction] => [
      `${feature.id}/${id}`,
      action,
    ]),
    ...feature.checks.flatMap(({ id, codes }) =>
      Object.entries(codes).map(
        ([code, { fix }]): [string, SetupAction | undefined] => [
          `${id} ${code}`,
          fix,
        ]
      )
    ),
  ]
  return actions.flatMap(([where, action]): { where: string; open: Open }[] =>
    action?.kind === "open" ? [{ where, open: action }] : []
  )
})

/** What the card's row says it reads. */
const reads = (kind: string): readonly string[] => {
  const row = THINGS.find((thing) => thing.kind === kind)
  return row !== undefined && "params" in row ? row.params : []
}

describe("what the setup opens", () => {
  test("there are steps and fixes to compare", () => {
    expect(opens.length).toBeGreaterThan(30)
  })

  test("is a card that exists, given only what that card reads", () => {
    const wrong = opens.flatMap(({ where, open }) => {
      if (!isThingKind(open.thing)) return [`${where}: no card ${open.thing}`]
      const known = reads(open.thing)
      return Object.keys(open.params ?? {})
        .filter((name) => !known.includes(name))
        .map((name) => `${where}: ${open.thing} does not read ${name}`)
    })
    expect(wrong).toEqual([])
  })

  test("names features and connections that exist", () => {
    const named = (thing: string, param: string) =>
      opens.flatMap(({ open }) =>
        open.thing === thing ? (open.params?.[param] ?? []) : []
      )
    const ids = features.map(({ id }) => id)
    const connectors = CONNECTOR_CATALOG.map(({ id }) => id)
    expect(named("setup", "feature").length).toBeGreaterThan(0)
    expect(named("connections", "connector").length).toBeGreaterThan(0)
    expect(ids).toEqual(expect.arrayContaining(named("setup", "feature")))
    expect(connectors).toEqual(
      expect.arrayContaining(named("connections", "connector"))
    )
  })
})
