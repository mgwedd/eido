import { describe, expect, test } from "vitest"
import {
  forPerson,
  goBack,
  goOn,
  openSteps,
  readFields,
  refusedField,
  sortProblems,
  startAt,
  takeIn,
  type SetupFeature,
} from "@/lib/setup/setup"
import { feature, fresh, problem, setup, step } from "./fixtures/setup"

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
