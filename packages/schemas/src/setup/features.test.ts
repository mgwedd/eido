import { expect, test } from "vitest"
import { actInWords } from "../access/words"

import {
  fact,
  FEATURES,
  problems,
  sourceOf,
  stepNotes,
  type Fact,
  type SetupAction,
  type SetupFeature,
} from "./index"

const features: readonly SetupFeature[] = FEATURES

const open: SetupAction = { kind: "open", label: "Open", thing: "setup" }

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

test("only a problem that a step of its feature settles is called unfinished", () => {
  for (const feature of features) {
    const steps = feature.steps.map(({ action }) => JSON.stringify(action))
    for (const { id, codes } of feature.checks)
      for (const [code, { unfinished, fix, level }] of Object.entries(codes))
        if (unfinished === true)
          expect(
            [level, steps.includes(JSON.stringify(fix))],
            `${id} ${code}`
          ).toEqual(["warn", true])
  }
})

test("a new person's way ends with the step that says so", () => {
  const needed = features.filter(
    ({ needed, steps }) => needed === true && steps.length > 0
  )
  expect(needed.at(-1)?.id).toBe("profile")
  expect(needed.at(-1)?.steps.map(({ id }) => id)).toEqual(["who"])
})

test("words are short, plain and free of dashes, commands are one line", () => {
  for (const feature of features) {
    const shown = [
      feature.title,
      feature.tip,
      ...feature.steps.flatMap((step) => [
        step.title,
        step.how ?? "",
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
      if (action.kind === "terminal") {
        expect(action.command).not.toMatch(/\n/)
        // What the app takes (setup-action.schema.json).
        expect(action.command.length, action.command).toBeLessThanOrEqual(300)
        // An install can keep its files, its keychain and its port elsewhere.
        expect(action.command).not.toMatch(/eido-dev|keychain-db|8443/)
      }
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

/** The cards the app has, by the kinds agreed for it: a step can open no other. */
const CARDS = [
  "access",
  "clean",
  "connections",
  "devices",
  "drive",
  "folders",
  "inbox",
  "messages",
  "routines",
  "model",
  "names",
  "pass",
  "passwords",
  "recovery",
  "setup",
  "update",
  "you",
]

test("a step or fix opens a card the app has", () => {
  const opened = features
    .flatMap(actionsOf)
    .flatMap((action) => (action.kind === "open" ? [action.thing] : []))
  expect(opened.filter((thing) => !CARDS.includes(thing))).toEqual([])
})

test("a fix writes only settings that a step declares, which is all the Mac accepts", () => {
  const written = (actions: readonly SetupAction[]) =>
    actions.flatMap((action) =>
      action.kind === "setting"
        ? action.settings.map(({ key, value }) => `${key}=${value ?? "?"}`)
        : []
    )
  const declared = new Set(
    written(features.flatMap(({ steps }) => steps.map(({ action }) => action)))
  )
  expect(
    written(features.flatMap(actionsOf)).filter((one) => !declared.has(one))
  ).toEqual([])
})

test("a cause is a real check, and no check is its own cause", () => {
  const causes = new Map(
    features.flatMap(({ checks }) =>
      checks.map(({ id, after = [] }) => [id, after] as const)
    )
  )
  /** Every cause of `id`, near and far; stops at `id` itself. */
  const behind = (id: string, seen = new Set<string>()): Set<string> => {
    for (const cause of causes.get(id) ?? [])
      if (!seen.has(cause)) behind(cause, seen.add(cause))
    return seen
  }
  for (const id of causes.keys()) {
    const all = behind(id)
    expect(
      [...all].filter((cause) => !causes.has(cause)),
      id
    ).toEqual([])
    expect(all.has(id), id).toBe(false)
  }
})

test("each check has one part of eido that answers it", () => {
  expect(sourceOf("mac.disk")).toBe("mac")
  expect(sourceOf("gmail.connection")).toBe("gate")
  expect(sourceOf("gmail.sync")).toBe("core")
  expect(sourceOf("toString")).toBeUndefined()
})

test("a step's note carries what an update has to say about it, and nothing more", () => {
  const plain = { id: "a", version: 1, title: "Do a", action: open }
  expect(
    stepNotes([
      {
        id: "mail",
        title: "Mail",
        group: "mail",
        tip: "Mail.",
        checks: [],
        steps: [
          { ...plain, tip: "Hidden.", opens: ["Everything."] },
          {
            ...plain,
            id: "b",
            version: 2,
            changed: "It moved.",
            optional: true,
            only: { platform: "darwin" },
          },
        ],
      },
    ])
  ).toEqual([
    { step: "mail/a", version: 1, title: "Do a" },
    {
      step: "mail/b",
      version: 2,
      title: "Do a",
      changed: "It moved.",
      optional: true,
      only: { platform: "darwin" },
    },
  ])
})

test("what stops eido comes first, and nothing hides it", () => {
  const seen = (...facts: Fact[]) =>
    problems(features, facts).map(({ check, code }) => `${check} ${code}`)
  const putBack = fact("mac.settings", "put-back")
  // The last saved setting was put back an hour ago; now a part has stopped.
  expect(seen(putBack, fact("mac.processes", "restarting", "the app"))).toEqual(
    ["mac.processes restarting", "mac.settings put-back"]
  )
  // Every other step is in the app, which the phone cannot open now.
  expect(
    seen(
      putBack,
      fact("model.file", "missing"),
      fact("phone-access.address", "missing")
    )[0]
  ).toBe("phone-access.address missing")
  // Settings that cannot be read do not say that there is no keychain.
  expect(
    seen(fact("mac.settings", "invalid"), fact("vault.keychain", "missing"))
  ).toEqual(["mac.settings invalid"])
  // eido runs on with damaged settings, so a part that is down is said too.
  expect(
    seen(fact("mac.settings", "damaged"), fact("mac.processes", "crashed", "x"))
  ).toEqual(["mac.settings damaged", "mac.processes crashed"])
  // Nobody can open eido while a part is started again.
  expect(
    problems(features, [fact("mac.processes", "restarting", "the app")])[0]
  ).toMatchObject({ level: "stop" })
})

test("what was never connected is not said to be unread", () => {
  const seen = (...facts: Fact[]) =>
    problems(features, facts).map(({ check }) => check)
  expect(
    seen(fact("things.connection", "off"), fact("things.sync", "not-yet"))
  ).toEqual([])
  expect(
    seen(
      fact("proton-drive.folders", "none"),
      fact("proton-drive.sync", "not-yet")
    )
  ).toEqual([])
  expect(
    seen(fact("things.connection", "healthy"), fact("things.sync", "not-yet"))
  ).toEqual(["things.sync"])
})

test("the reader that hangs is restarted, not only started", () => {
  const fixes = [
    fact("gmail.sync", "failing"),
    fact("search.index", "failing"),
    fact("search.index", "not-reporting"),
  ].map((one) => problems(features, [one])[0]?.fix)
  for (const fix of fixes)
    expect(fix).toMatchObject({ kind: "repair", repair: "restart-core" })
})

test("no step waits for a check that only a later step can pass", () => {
  // Two steps proved by the very same answers: the first of them cannot be proved by itself.
  const stuck = features.flatMap((feature) =>
    feature.steps.flatMap((step, index) => {
      if (step.done === undefined || step.ticks === true) return []
      const same = feature.steps
        .slice(index + 1)
        .some(
          (later) =>
            later.done?.check === step.done?.check &&
            later.done?.codes.join() === step.done?.codes.join()
        )
      return same ? [`${feature.id}/${step.id}`] : []
    })
  )
  expect(stuck).toEqual([])
})

test("the step for Claude's to-do changes names what the rule's own sentence says", () => {
  const how = features
    .find(({ id }) => id === "things")
    ?.steps.find(({ id }) => id === "claude")?.how
  expect(how).toContain(`"${actInWords("claude", "todos", 1)}"`)
  expect(how).toContain(`"${actInWords("claude", "todos", 2)}"`)
})
