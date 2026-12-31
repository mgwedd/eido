import { describe, expect, test } from "vitest"

import {
  featureViews,
  forYou,
  newlyProved,
  problems,
  settingFields,
} from "./engine"
import type {
  Fact,
  SetupAction,
  SetupFeature,
  SetupStep,
  StepRecord,
} from "./model"

const MAC = { platform: "darwin", plane: "single" } as const
const AT = "2026-12-24T10:00:00.000Z"
const LATER = "2026-12-24T11:00:00.000Z"

const card: SetupAction = { kind: "open", label: "Open", thing: "connections" }

const step = (id: string, change: Partial<SetupStep> = {}): SetupStep => ({
  id,
  version: 1,
  title: `Do ${id}`,
  action: card,
  ...change,
})

/** eido needs `core`: one step a check proves, one the person ticks. */
const core: SetupFeature = {
  id: "core",
  title: "Core",
  group: "start",
  needed: true,
  tip: "Needed.",
  steps: [
    step("start", { done: { check: "core.agent", codes: ["on"] } }),
    step("key"),
  ],
  checks: [
    {
      id: "core.running",
      after: ["core.agent"],
      codes: {
        yes: { level: "ok", says: "Runs." },
        no: { level: "stop", says: "Does not run.", fix: card },
      },
    },
    {
      id: "core.agent",
      codes: {
        on: { level: "ok", says: "Starts by itself." },
        off: { level: "warn", says: "Does not start by itself.", fix: card },
        broken: { level: "stop", says: "Cannot start.", fix: card },
      },
    },
  ],
}

const app = step("app", { done: { check: "mail.app", codes: ["there"] } })
const password = step("password", {
  done: { check: "mail.connection", codes: ["healthy", "offline"] },
})

/** `mail` is a choice: two steps in a row, then an optional one. */
const mail: SetupFeature = {
  id: "mail",
  title: "Mail",
  group: "mail",
  tip: "A choice.",
  steps: [app, password, step("extra", { optional: true })],
  checks: [
    {
      id: "mail.app",
      codes: {
        there: { level: "ok", says: "Installed." },
        missing: { level: "off", says: "Not installed." },
      },
    },
    {
      id: "mail.connection",
      codes: {
        healthy: { level: "ok", says: "Connected." },
        off: { level: "off", says: "Not connected." },
        offline: { level: "note", says: "Away." },
        refused: {
          level: "warn",
          says: "Refused {detail} times.",
          means: "No mail. It ends on {detail}.",
          fix: card,
        },
      },
    },
  ],
}

const features = [core, mail]

const facts = (codes: Record<string, string>): Fact[] =>
  Object.entries(codes).map(([check, code]) => ({ check, code }))

const FRESH = facts({
  "core.running": "yes",
  "core.agent": "off",
  "mail.app": "missing",
  "mail.connection": "off",
})
const SET_UP = facts({
  "core.running": "yes",
  "core.agent": "on",
  "mail.app": "there",
  "mail.connection": "healthy",
})

const record = (key: string, change: Partial<StepRecord> = {}): StepRecord => ({
  step: key,
  version: 1,
  state: "done",
  at: AT,
  ...change,
})

const EVERY = [
  record("core/start"),
  record("core/key"),
  record("mail/app"),
  record("mail/password"),
]

const look = (
  all: readonly SetupFeature[],
  now: readonly Fact[],
  records: readonly StepRecord[]
) => {
  const views = featureViews(all, now, records, MAC)
  return {
    states: Object.fromEntries(
      views.flatMap(({ id, steps }) =>
        steps.map(({ id: name, state }) => [`${id}/${name}`, state])
      )
    ),
    features: Object.fromEntries(views.map(({ id, state }) => [id, state])),
    next: Object.fromEntries(views.map(({ id, next }) => [id, next])),
    forYou: forYou(views, records).map(
      ({ feature, step: { id } }) => `${feature.id}/${id}`
    ),
  }
}

/** `mail` with one step replaced or added. */
const mailWith = (steps: readonly SetupStep[]): SetupFeature[] => [
  core,
  { ...mail, steps },
]

describe("where a person stands", () => {
  test("a fresh install is asked only for what eido needs", () => {
    expect(look(features, FRESH, [])).toEqual({
      states: {
        "core/start": "todo",
        "core/key": "todo",
        "mail/app": "todo",
        "mail/password": "todo",
        "mail/extra": "todo",
      },
      features: { core: "off", mail: "off" },
      next: { core: "start", mail: "app" },
      forYou: ["core/start", "core/key"],
    })
  })

  test("an install from before the setup is asked nothing its checks can prove", () => {
    const seen = look(features, SET_UP, [])
    expect(seen.features).toEqual({ core: "part", mail: "on" })
    // `key` has no check, so it is the one thing eido has to ask.
    expect(seen.forYou).toEqual(["core/key"])

    const written = newlyProved(features, SET_UP, [], MAC, AT)
    expect(written).toEqual([
      record("core/start"),
      record("mail/app"),
      record("mail/password"),
    ])
    expect(newlyProved(features, SET_UP, written, MAC, LATER)).toEqual([])
  })

  test("what eido needs goes on at the step where it stopped", () => {
    const now = facts({ "core.agent": "on", "mail.app": "missing" })
    const seen = look(features, now, [record("core/start")])
    expect(seen.features).toEqual({ core: "part", mail: "off" })
    expect(seen.forYou).toEqual(["core/key"])
  })

  test("a choice left halfway, or half there by itself, is not brought up; it goes on in the list", () => {
    const core = [record("core/start"), record("core/key")]
    const now = facts({
      "core.agent": "on",
      "mail.app": "there",
      "mail.connection": "off",
    })
    for (const records of [core, [...core, record("mail/app")]]) {
      const seen = look(features, now, records)
      expect(seen.features).toEqual({ core: "on", mail: "part" })
      expect(seen.next["mail"]).toBe("password")
      expect(seen.forYou).toEqual([])
    }
    expect(newlyProved(features, now, core, MAC, LATER)).toEqual([
      record("mail/app", { at: LATER }),
    ])
  })

  test("a step for another kind of computer is not shown or written down", () => {
    const only = { platform: "darwin", plane: "single" } as const
    const linux = { platform: "linux", plane: "single" } as const
    const split = { platform: "darwin", plane: "split" } as const
    const macOnly = mailWith([{ ...app, only }])
    const shown = (install: Parameters<typeof featureViews>[3]) =>
      featureViews(macOnly, SET_UP, [], install).map(({ id }) => id)
    expect(shown(MAC)).toEqual(["core", "mail"])
    expect(shown(linux)).toEqual(["core"])
    expect(shown(split)).toEqual(["core"])
    expect(newlyProved(macOnly, SET_UP, [], linux, AT)).toEqual([
      record("core/start"),
    ])
  })
})

describe("after an update", () => {
  test("a raised version brings back that step, and its check does not settle it", () => {
    const raised = mailWith([
      app,
      { ...password, version: 2, changed: "The app was replaced." },
    ])
    const seen = look(raised, SET_UP, EVERY)
    expect(seen.states).toMatchObject({
      "mail/app": "done",
      "mail/password": "changed",
    })
    expect(seen.features).toEqual({ core: "on", mail: "on" })
    expect(seen.next["mail"]).toBe("password")
    expect(seen.forYou).toEqual(["mail/password"])
    expect(newlyProved(raised, SET_UP, EVERY, MAC, LATER)).toEqual([])

    const view = featureViews(raised, SET_UP, EVERY, MAC)[1]?.steps[1]
    expect(view).toMatchObject({
      changed: "The app was replaced.",
      ticks: true,
    })
    const looked = [
      ...EVERY,
      record("mail/password", { version: 2, at: LATER }),
    ]
    expect(look(raised, SET_UP, looked).forYou).toEqual([])
  })

  test("someone new gets the raised step once, without the note on what changed", () => {
    const raised = mailWith([{ ...app, version: 3, changed: "Moved." }])
    const view = featureViews(raised, FRESH, [], MAC)[1]?.steps[0]
    expect(view).toMatchObject({ state: "todo", ticks: false })
    expect(view).not.toHaveProperty("changed")
    expect(newlyProved(raised, SET_UP, [], MAC, AT)).toContainEqual(
      record("mail/app", { version: 3 })
    )
  })

  test("a step added to a feature that was finished is asked once, with why; an optional one only offered", () => {
    const choose = step("choose", { changed: "Now you can choose." })
    const added = mailWith([...mail.steps, choose])
    const news = (now: readonly Fact[], records: readonly StepRecord[]) =>
      featureViews(added, now, records, MAC)[1]?.steps[3]?.changed
    expect(look(added, SET_UP, EVERY).forYou).toEqual(["mail/choose"])
    expect(news(SET_UP, EVERY)).toBe("Now you can choose.")
    const looked = [...EVERY, record("mail/choose")]
    expect(look(added, SET_UP, looked).forYou).toEqual([])
    // To whoever never had it, or was not through with it, it is a step like the others.
    expect(look(added, FRESH, []).forYou).toEqual(["core/start", "core/key"])
    const halfway = facts({ "core.agent": "on", "mail.app": "there" })
    const half = EVERY.slice(0, 3)
    expect(look(added, halfway, half).forYou).toEqual([])
    expect(news(halfway, half)).toBeUndefined()
    const offered = look(features, SET_UP, EVERY)
    expect(offered.states["mail/extra"]).toBe("todo")
    expect(offered.next["mail"]).toBe("extra")
    expect(offered.forYou).toEqual([])
  })

  test("going back to an older version undoes no step", () => {
    const newer = EVERY.map((done) => ({ ...done, version: 2 }))
    const seen = look(features, SET_UP, newer)
    expect(seen.forYou).toEqual([])
    expect(seen.states["core/key"]).toBe("done")
    expect(newlyProved(features, SET_UP, newer, MAC, LATER)).toEqual([])
  })
})

describe("steps left for later", () => {
  const skipped = record("mail/password", { state: "skipped" })
  const records = [...EVERY.slice(0, 3), skipped]
  const now = facts({
    "core.agent": "on",
    "mail.app": "there",
    "mail.connection": "off",
  })

  test("a skipped step is offered in its feature and never counted as open", () => {
    const seen = look(features, now, records)
    expect(seen.states["mail/password"]).toBe("skipped")
    expect(seen.features["mail"]).toBe("on")
    expect(seen.forYou).toEqual([])
  })

  test("raising its version does not bring it back", () => {
    const raised = mailWith([
      app,
      { ...password, version: 2, changed: "Moved." },
    ])
    expect(look(raised, now, records).forYou).toEqual([])
  })

  test("doing it anyway counts, and is written down", () => {
    expect(look(features, SET_UP, records).states["mail/password"]).toBe("done")
    expect(newlyProved(features, SET_UP, records, MAC, LATER)).toEqual([
      record("mail/password", { at: LATER }),
    ])
  })

  test("a feature with every step skipped is off", () => {
    const none = ["mail/app", "mail/password"].map((key) =>
      record(key, { state: "skipped" })
    )
    expect(look(features, FRESH, none).features["mail"]).toBe("off")
  })
})

describe("when something stops working", () => {
  test("a step whose check says no is not done, and is a problem instead of news", () => {
    const now = facts({
      "core.agent": "off",
      "mail.app": "there",
      "mail.connection": "refused",
    })
    const seen = look(features, now, EVERY)
    expect(seen.states).toMatchObject({
      "core/start": "todo",
      "mail/password": "todo",
    })
    expect(seen.next["mail"]).toBe("password")
    expect(seen.forYou).toEqual([])
    expect(problems(features, now).map(({ check }) => check)).toEqual([
      "core.agent",
      "mail.connection",
    ])
  })

  test("a passing trouble the step allows for takes nothing back", () => {
    const now = facts({ "mail.app": "there", "mail.connection": "offline" })
    expect(look(features, now, EVERY).states["mail/password"]).toBe("done")
  })

  test("a check that did not answer takes nothing back either", () => {
    const seen = look(features, [], EVERY)
    expect(seen.features).toEqual({ core: "on", mail: "on" })
    expect(seen.forYou).toEqual([])
  })
})

describe("problems", () => {
  const next: SetupAction = { ...card, label: "Pick a mailbox" }
  const picking: SetupFeature = {
    ...mail,
    steps: [app, step("pick", { action: next })],
    checks: [
      {
        id: "mail.box",
        codes: {
          none: {
            level: "warn",
            says: "No mailbox is picked.",
            fix: next,
            unfinished: true,
          },
          gone: { level: "warn", says: "The mailbox is gone.", fix: next },
        },
      },
    ],
  }
  const level = (code: string, records?: readonly StepRecord[]) =>
    problems([picking], facts({ "mail.box": code }), records)[0]?.level

  test("a step that was never done is worth knowing; undone again, it is a problem", () => {
    expect(level("none")).toBe("note")
    expect(level("none", [record("mail/app")])).toBe("note")
    expect(level("none", [record("mail/pick", { state: "skipped" })])).toBe(
      "note"
    )
    expect(level("none", [record("mail/pick")])).toBe("warn")
    expect(level("gone")).toBe("warn")
  })

  test("what blocks comes first, then what eido needs, then the order of the list", () => {
    const now = facts({
      "mail.connection": "refused",
      "core.running": "no",
      "core.agent": "off",
      "mail.app": "nonsense",
    })
    expect(
      problems([mail, core], now).map(({ check, level }) => [check, level])
    ).toEqual([
      ["core.running", "stop"],
      ["core.agent", "warn"],
      ["mail.app", "warn"],
      ["mail.connection", "warn"],
    ])
    expect(
      problems(features, facts({ "mail.connection": "offline" }))
    ).toMatchObject([{ level: "note" }])
  })

  test("a problem is left out while its cause is one at least as bad", () => {
    const both = (agent: string) =>
      problems(
        features,
        facts({ "core.running": "no", "core.agent": agent })
      ).map(({ check }) => check)
    expect(both("broken")).toEqual(["core.agent"])
    expect(both("off")).toEqual(["core.running", "core.agent"])
    expect(both("on")).toEqual(["core.running"])
  })

  test("what works or was never turned on is not a problem", () => {
    expect(
      problems(
        features,
        facts({
          "core.running": "yes",
          "mail.app": "missing",
          "mail.connection": "off",
          "nobody.knows": "this-check",
        })
      )
    ).toEqual([])
  })

  test.each(["never-heard-of", "constructor"])(
    "an answer without words (%s) is said plainly, with a next step",
    (code) => {
      expect(problems(features, facts({ "mail.app": code }))).toEqual([
        {
          check: "mail.app",
          code,
          feature: "mail",
          title: "Mail",
          level: "warn",
          says: "One part of eido gave an answer this version does not know.",
          means: "Parts of eido may be on different versions.",
          fix: {
            kind: "terminal",
            label: "Bring them together",
            command: "pnpm stack:update",
          },
        },
      ])
    }
  )

  test("the detail goes into the words, and a sentence without its detail is left out", () => {
    const refused = { check: "mail.connection", code: "refused" }
    expect(problems(features, [{ ...refused, detail: "3" }])[0]).toMatchObject({
      says: "Refused 3 times.",
      means: "No mail. It ends on 3.",
    })
    expect(problems(features, [refused])[0]).toMatchObject({
      says: "Refused unknown times.",
      means: "No mail.",
    })
  })
})

describe("a step whose proof comes from a later one", () => {
  const project = step("project", {
    ticks: true,
    done: { check: "mail.connection", codes: ["healthy", "offline"] },
  })
  const withProject = mailWith([project, password])
  const not = facts({ "mail.connection": "off" })

  test("can be ticked, and the check that cannot see it yet takes no tick back", () => {
    const view = featureViews(withProject, not, [], MAC)[1]?.steps[0]
    expect(view).toMatchObject({ state: "todo", ticks: true })
    const ticked = [record("mail/project")]
    const seen = look(withProject, not, ticked)
    expect(seen.states["mail/project"]).toBe("done")
    expect(seen.next["mail"]).toBe("password")
  })

  test("is done without a tick once the later step is", () => {
    const seen = look(withProject, facts({ "mail.connection": "healthy" }), [])
    expect(seen.states).toMatchObject({
      "mail/project": "done",
      "mail/password": "done",
    })
  })
})

test("a note about something that was never set up is left out, a warning is not", () => {
  const code = (level: "off" | "note" | "warn") => ({
    level,
    says: level,
    ...(level === "warn" ? { fix: card } : {}),
  })
  const odd: SetupFeature = {
    ...core,
    checks: [
      { id: "core.link", codes: { off: code("off") } },
      {
        id: "core.sync",
        after: ["core.link"],
        codes: { "not-yet": code("note"), failing: code("warn") },
      },
    ],
  }
  const seen = (sync: string) =>
    problems([odd], facts({ "core.link": "off", "core.sync": sync })).map(
      (problem) => problem.code
    )
  expect(seen("not-yet")).toEqual([])
  expect(seen("failing")).toEqual(["failing"])
  expect(
    problems([odd], facts({ "core.sync": "not-yet" })).map((p) => p.code)
  ).toEqual(["not-yet"])
})

test("the settings the setup may write are those of its steps and its fixes", () => {
  const writes = (key: string, value?: string): SetupAction => ({
    kind: "setting",
    label: "Save",
    settings: [value === undefined ? { key } : { key, value }],
  })
  const feature: SetupFeature = {
    ...core,
    steps: core.steps.map((step) => ({ ...step, action: writes("FROM_STEP") })),
    checks: [
      {
        id: "core.link",
        codes: {
          failing: { level: "warn", says: "x", fix: writes("FROM_FIX", "1") },
          fine: { level: "ok", says: "y" },
        },
      },
    ],
  }
  expect(new Set(settingFields([feature]).map(({ key }) => key))).toEqual(
    new Set(["FROM_STEP", "FROM_FIX"])
  )
  expect(settingFields([{ ...feature, steps: [] }])).toEqual([
    { key: "FROM_FIX", value: "1" },
  ])
})
