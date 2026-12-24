import { expect, test } from "vitest"

import { fact, FEATURES, type SetupAction, type SetupFeature } from "./index"

const features: readonly SetupFeature[] = FEATURES

const duplicates = (ids: readonly string[]): string[] =>
  ids.filter((id, index) => ids.indexOf(id) !== index)

const actionsOf = (feature: SetupFeature): SetupAction[] => [
  ...feature.steps.map((step) => step.action),
  ...feature.checks.flatMap((check) =>
    Object.values(check.codes).flatMap(({ fix }) =>
      fix === undefined ? [] : [fix]
    )
  ),
]

test("feature, step and check ids are unique, so a record or a fact names one thing", () => {
  expect(duplicates(features.map(({ id }) => id))).toEqual([])
  expect(
    duplicates(features.flatMap(({ checks }) => checks.map(({ id }) => id)))
  ).toEqual([])
  for (const feature of features)
    expect(duplicates(feature.steps.map(({ id }) => id))).toEqual([])
})

test.each(features.map((feature) => [feature.id, feature] as const))(
  "%s: steps are proved by answers that exist, and problems have a next step",
  (_, feature) => {
    const checks = new Map(
      features.flatMap((other) => other.checks).map((c) => [c.id, c])
    )
    for (const check of feature.checks)
      expect(check.id.startsWith(`${feature.id}.`), check.id).toBe(true)
    for (const step of feature.steps) {
      if (step.version > 1)
        expect(step.changed, `${step.id} says what changed`).toBeTruthy()
      if (step.done === undefined) continue
      const codes = Object.keys(checks.get(step.done.check)?.codes ?? {})
      expect(codes).toEqual(expect.arrayContaining([...step.done.codes]))
    }
    for (const check of feature.checks)
      for (const [code, words] of Object.entries(check.codes))
        if (words.level === "warn" || words.level === "stop")
          expect(words.fix, `${check.id} ${code} has a next step`).toBeDefined()
  }
)

test("words are short, plain and free of dashes, commands are one line", () => {
  for (const feature of features) {
    const shown = [
      feature.title,
      feature.tip,
      ...feature.steps.flatMap((step) => [
        step.title,
        step.tip ?? "",
        step.changed ?? "",
        ...(step.opens ?? []),
      ]),
      ...feature.checks.flatMap((check) =>
        Object.values(check.codes).flatMap((words) => [
          words.says,
          words.means ?? "",
        ])
      ),
    ]
    for (const text of shown) {
      expect(text).not.toMatch(/[—–]/)
      expect(text.length, text).toBeLessThanOrEqual(220)
    }
    for (const action of actionsOf(feature)) {
      expect(action.label.length, action.label).toBeLessThanOrEqual(40)
      if (action.kind === "terminal") expect(action.command).not.toMatch(/\n/)
      if (action.kind === "link") expect(action.url).toMatch(/^https:\/\//)
    }
  }
})

test("a fact is typed from the words", () => {
  expect(fact("updates.daily", "on")).toEqual({
    check: "updates.daily",
    code: "on",
  })
  // @ts-expect-error a code without words does not compile
  fact("updates.daily", "maybe")
})
