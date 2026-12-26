import { describe, expect, test } from "vitest"
import {
  broken,
  forPerson,
  goBack,
  goOn,
  leftForLater,
  openSteps,
  progress,
  readFields,
  refusedField,
  sortProblems,
  startAt,
  startLater,
  takeIn,
  titleOf,
  typedHint,
  type SetupFeature,
} from "@/lib/setup/setup"
import {
  changed,
  feature,
  fresh,
  problem,
  settled,
  setup,
  step,
} from "./fixtures/setup"

/** The same setup with one step in another state. */
const withStep = (
  key: string,
  state: "done" | "skipped" | "todo"
): typeof fresh => ({
  ...fresh,
  features: fresh.features.map((one) => ({
    ...one,
    steps: one.steps.map((s) =>
      `${one.id}/${s.id}` === key ? { ...s, state } : s
    ),
  })),
  forYou: fresh.forYou.filter((one) => one !== key || state === "todo"),
})

const keys = (steps: { key: string }[]) => steps.map(({ key }) => key)

describe("which step comes", () => {
  test("what eido needs comes before the rest, each in the order given", () => {
    expect(keys(forPerson(fresh))).toEqual([
      "basics/phone",
      "basics/start",
      "mail/connect",
      "mail/name",
    ])
  })

  test("what an update changed comes before all of it", () => {
    const again = {
      ...fresh,
      features: fresh.features.map((one) => ({
        ...one,
        steps: one.steps.map((s) =>
          s.id === "name" ? { ...s, state: "changed" as const } : s
        ),
      })),
    }
    expect(keys(forPerson(again))[0]).toBe("mail/name")
    expect(startAt(again).key).toBe("mail/name")
  })

  test("a step this page does not know is left out", () => {
    expect(forPerson(setup({ forYou: ["gone/step"] }))).toEqual([])
  })

  test("in a feature: changed, then missing, then optional, then left for later", () => {
    const one: SetupFeature = feature("mail", "part", [
      step("later", { state: "skipped" }),
      step("extra", { optional: true }),
      step("done", { state: "done" }),
      step("todo"),
      step("again", { state: "changed" }),
    ])
    expect(keys(openSteps(one))).toEqual([
      "mail/again",
      "mail/todo",
      "mail/extra",
      "mail/later",
    ])
  })

  test("opens on what needs this person, or on the feature asked for", () => {
    expect(startAt(fresh).key).toBe("basics/phone")
    expect(startAt(fresh, "calendar").key).toBe("calendar/allow")
    expect(startAt(fresh, "unknown").key).toBe("basics/phone")
    expect(startAt(setup()).key).toBeNull()
  })
})

describe("how far along", () => {
  const at = (position: Parameters<typeof progress>[1], value = fresh) => {
    const { place, steps } = progress(value, position)
    return [place, ...keys([...steps])]
  }
  const all = ["basics/phone", "basics/start", "mail/connect", "mail/name"]

  test("counts everything that needs this person, across features", () => {
    const first = startAt(fresh)
    expect(at(first)).toEqual([1, ...all])
    const second = goOn(fresh, first, "later")
    expect(at(second)).toEqual([2, ...all])
    // The Mac has written it down, so it no longer asks for it; the count stays.
    const kept = withStep("basics/phone", "skipped")
    expect(at(second, kept)).toEqual([2, ...all])
    expect(at(goBack(kept, second), kept)).toEqual([1, ...all])
  })

  test("in one feature it counts that feature's steps, the done ones too", () => {
    expect(at(startAt(fresh, "mail"))).toEqual([
      2,
      "mail/install",
      "mail/connect",
      "mail/name",
    ])
  })
})

describe("left for later", () => {
  const put = withStep("basics/start", "skipped")

  test("only what eido needs counts, and it can be taken up again", () => {
    expect(keys(leftForLater(put))).toEqual(["basics/start"])
    expect(leftForLater(withStep("mail/name", "skipped"))).toEqual([])
    const at = startLater(put)
    expect(at.key).toBe("basics/start")
    expect(goOn(put, at, "later").key).toBeNull()
  })
})

describe("moving through", () => {
  test("Later goes on, also before the Mac has written it down", () => {
    const next = goOn(fresh, startAt(fresh), "later")
    expect(next.key).toBe("basics/start")
    expect(next.said).toBe("Left for later. Next: Do start.")
  })

  test("the last step leads to the list", () => {
    const at = goOn(fresh, startAt(fresh, "calendar"), "done")
    expect(at.key).toBeNull()
    expect(at.said).toBe("Done. Nothing left here.")
    expect(goOn(fresh, at, "next")).toBe(at)
  })

  test("Back shows the step before, and Next returns", () => {
    const second = goOn(fresh, startAt(fresh), "later")
    const first = goBack(fresh, second)
    expect(first).toMatchObject({ key: "basics/phone", back: true, trail: [] })
    expect(goOn(fresh, first, "next").key).toBe("basics/start")
    expect(goBack(fresh, first)).toMatchObject({ key: null, back: false })
  })

  test("a step whose check passes makes way for the next by itself", () => {
    const at = takeIn(withStep("basics/phone", "done"), startAt(fresh))
    expect(at.key).toBe("basics/start")
    expect(at.said).toBe("Done. Next: Do start.")
  })

  test("an open step stays though an earlier one opened again", () => {
    const at = startAt(withStep("basics/phone", "done"))
    expect(at.key).toBe("basics/start")
    expect(takeIn(fresh, at)).toBe(at)
  })

  test("a step brought back stays, also when it is done", () => {
    const at = goBack(fresh, goOn(fresh, startAt(fresh), "done"))
    expect(takeIn(withStep("basics/phone", "done"), at)).toBe(at)
  })

  test("a step the new version no longer has is replaced", () => {
    const at = { ...startAt(fresh), key: "basics/gone" }
    expect(takeIn(fresh, at).key).toBe("basics/phone")
  })
})

describe("setting fields", () => {
  const fields = [
    { key: "EIDO_BRIDGE", ask: "Bridge" },
    { key: "EIDO_BRIDGE_PORT", ask: "Port" },
    { key: "EIDO_FIXED", value: "1" },
  ]

  test("takes what was typed without the spaces around it, and fixed values as they are", () => {
    expect(
      readFields(fields, { EIDO_BRIDGE: " me ", EIDO_BRIDGE_PORT: "1143" })
    ).toEqual({
      ok: true,
      set: [
        { key: "EIDO_BRIDGE", value: "me" },
        { key: "EIDO_BRIDGE_PORT", value: "1143" },
        { key: "EIDO_FIXED", value: "1" },
      ],
    })
  })

  test("names each empty field", () => {
    expect(readFields(fields, { EIDO_BRIDGE: "  " })).toEqual({
      ok: false,
      problems: {
        EIDO_BRIDGE: "Fill this in.",
        EIDO_BRIDGE_PORT: "Fill this in.",
      },
    })
  })

  test("an email address is asked for as people write one", () => {
    const [contact] = [
      { key: "EIDO_CONTACT", ask: "Email", hint: "mailto:you@example.com" },
    ]
    const read = (typed: string) =>
      readFields([contact], { EIDO_CONTACT: typed })
    expect(typedHint(contact.hint)).toBe("you@example.com")
    for (const typed of ["sam@example.com", "mailto:sam@example.com"])
      expect(read(typed)).toEqual({
        ok: true,
        set: [{ key: "EIDO_CONTACT", value: "mailto:sam@example.com" }],
      })
    expect(read("https://example.com/contact")).toMatchObject({ ok: true })
    expect(read("sam@example")).toEqual({
      ok: false,
      problems: { EIDO_CONTACT: "Type a whole email address." },
    })
    expect(
      readFields([{ ...contact, hint: "you@example.com" }], {
        EIDO_CONTACT: "sam@example.com",
      })
    ).toMatchObject({ set: [{ value: "sam@example.com" }] })
  })

  test("puts the Mac's reason under its own field, in the field's words", () => {
    expect(
      refusedField(fields, "Not done: EIDO_BRIDGE_PORT must be a port.")
    ).toEqual({ EIDO_BRIDGE_PORT: "Port must be a port." })
    expect(
      refusedField([{ key: "EIDO_X" }], "EIDO_X must be one line")
    ).toEqual({ EIDO_X: "This must be one line." })
    expect(refusedField(fields, "The disk is full.")).toBeUndefined()
  })
})

test("problems: what blocks comes first, what is only worth knowing apart", () => {
  const warn = problem({ code: "warn" })
  const stop = problem({ code: "stop", level: "stop" })
  const note = problem({ code: "note", level: "note" })
  expect(sortProblems(setup({ problems: [note, warn, stop] }))).toEqual({
    wrong: [stop, warn],
    notes: [note],
  })
})

test("a problem whose next step waits in the setup is the setup's to tell", () => {
  const [mail] = fresh.features
  const action = mail?.steps[1]?.action
  const same = problem({ code: "missing" })
  expect(same.fix).toEqual(action)
  const other = problem({
    code: "other",
    fix: { kind: "open", label: "Look", thing: "model" },
  })
  const dead = problem({ code: "dead", level: "stop" })
  const value = { ...fresh, problems: [same, other, dead] }
  expect(broken(value).map(({ code }) => code)).toEqual(["dead", "other"])
  // Once nothing is left to set up, it counts.
  expect(broken({ ...value, forYou: [] })).toHaveLength(3)
})

test("a warning is not left out for a step that opens the same card for something else", () => {
  const open = { kind: "open", thing: "recovery" } as const
  const keep = step("key", { action: { ...open, label: "How it works" } })
  const value = setup({
    features: [feature("mail", "part", [keep])],
    forYou: ["mail/key"],
    problems: [problem({ fix: { ...open, label: "See the recovery" } })],
  })
  expect(broken(value)).toHaveLength(1)
})

test("what the person left for later is not brought up as broken", () => {
  const later = (feature: string) => ({
    ...settled,
    problems: [problem({ feature })],
  })
  expect(broken(later("mail"))).toEqual([])
  // Another feature with the same next step was not left for later.
  expect(broken(later("calendar"))).toHaveLength(1)
})

test("what waits is one list: what an update changed first, then the rest", () => {
  const value = {
    ...fresh,
    features: [
      ...fresh.features,
      feature("claude", "on", [step("may", { state: "changed", version: 2 })]),
    ],
    forYou: [...fresh.forYou, "claude/may"],
  }
  const at = startAt(value)
  expect(at.key).toBe("claude/may")
  expect(progress(value, at)).toMatchObject({ place: 1 })
  expect(progress(value, at).steps).toHaveLength(5)
  expect(goOn(value, at, "done").key).toBe("basics/phone")
})

test("the card is called after what the person came for", () => {
  const owner = { ...fresh, settled: true }
  const title = (value: typeof fresh, ...of: [string?]) =>
    titleOf(value, startAt(value, ...of))
  // Null keeps "Set up eido", for whoever is doing that.
  expect(title(fresh)).toBeNull()
  expect(title(fresh, "mail")).toBeNull()
  expect(title(owner)).toBe("Four things to look at")
  const second = goOn(owner, startAt(owner), "later")
  expect(titleOf(owner, second)).toBe("Four things to look at")
  expect(title(owner, "mail")).toBe("What eido can do")
  expect(title(settled)).toBe("What eido can do")
})

test("of a feature that is finished, the list says so once", () => {
  const at = startAt(changed)
  expect(goOn(changed, at, "later").finished).toBeNull()
  const list = goOn(changed, at, "done")
  expect(list).toMatchObject({ key: null, finished: "Do connect" })
  expect(goBack(changed, list).finished).toBeNull()
})
