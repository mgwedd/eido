import { fact } from "@eido/schemas"
import { expect, test } from "vitest"
import { fitsOver, notices } from "@/lib/setup/notices"
import {
  changed,
  feature,
  fresh,
  last,
  offer,
  problem,
  run,
  settled,
  setup,
  step,
  told,
  update,
} from "./fixtures/setup"

const warned = setup({ problems: [problem()] })
const stopped = setup({
  problems: [problem(), problem({ level: "stop", says: "It is down." })],
})

test("says nothing when all is well, or nothing could be read", () => {
  expect(notices(settled, update())).toBeNull()
  expect(notices(undefined, undefined)).toBeNull()
})

test("an update that runs comes before anything else", () => {
  expect(notices(stopped, update({ run: run("building") }))).toEqual({
    text: "eido is updating",
    thing: "update",
    mark: "busy",
  })
})

test("an update that did not go in is told once", () => {
  const went = last({ result: "went_back", why: "did_not_start" })
  expect(notices(stopped, update({ last: went }))).toEqual({
    text: "The last update did not go in",
    thing: "update",
    mark: "waits",
  })
  expect(notices(settled, update({ last: { ...went, seen: true } }))).toBeNull()
})

test("what stops eido, with how much else is wrong", () => {
  expect(notices(stopped, update({ last: last() }))).toEqual({
    text: "It is down. (1 more)",
    thing: "health",
    mark: "stopped",
  })
})

test("without the part that runs eido, silence is not taken for health", () => {
  expect(notices(setup({ mac: "not-answering" }), undefined)).toEqual({
    text: "Part of eido is not answering",
    thing: "health",
    mark: "stopped",
  })
})

test("after an update: what to look at, else that it is in", () => {
  // What was left before the update is not the update's doing.
  expect(notices(fresh, update({ last: last() }))?.text).toBe(
    "eido is updated. See what's new"
  )
  expect(notices(changed, update({ last: last({ seen: true }) }))).toEqual({
    text: "One thing to look at",
    thing: "setup",
    mark: "waits",
  })
  expect(notices(warned, update({ last: last() }))).toEqual({
    text: "eido is updated. See what's new",
    thing: "update",
    mark: "so",
  })
})

test("then what is broken, a newer version, and what is left to set up", () => {
  expect(notices(warned, update({ offer: offer() }))?.text).toBe(
    "The bridge is not running."
  )
  expect(notices(fresh, update({ offer: offer() }))).toEqual({
    text: "A newer eido is ready",
    thing: "update",
    mark: "waits",
  })
  expect(notices(fresh, undefined)).toEqual({
    text: "Four steps left to set up",
    thing: "setup",
    mark: "waits",
  })
})

test("new defaults for who gets what are the day's to tell, unless more is left", () => {
  const defaults = feature("access", "off", [step("defaults")])
  const alone = setup({ features: [defaults], forYou: ["access/defaults"] })
  expect(notices(alone, undefined)).toBeNull()
  expect(notices(alone, update({ last: last() }))?.text).toBe(
    "eido is updated. See what's new"
  )
  const two = setup({
    settled: true,
    features: [defaults, feature("mail", "part", [step("connect")])],
    forYou: ["access/defaults", "mail/connect"],
  })
  expect(notices(two, undefined)?.text).toBe("Two things to look at")
})

test("the owner is asked for one thing at a time; what stops eido is always said", () => {
  // Also for an owner who linked an assistant only later, whose step was settled before.
  const defaults = setup({ problems: told(fact("access.defaults", "waiting")) })
  const waits = { text: "Look", thing: "health", mark: "waits" } as const
  const over = (
    active: Parameters<typeof fitsOver>[1],
    notice: Parameters<typeof fitsOver>[0] = waits,
    putOff = false
  ) => fitsOver(notice, active, defaults, putOff)
  // These cards ask for something themselves.
  for (const active of ["setup", "update", "health"] as const)
    expect(over(active), active).toBe(false)
  // The day asks about the new defaults, until the owner says not now.
  expect(over("day")).toBe(false)
  expect(over("day", waits, true)).toBe(true)
  expect(fitsOver(waits, "day", settled, false)).toBe(true)
  expect(over("money")).toBe(true)
  // News and what has stopped are no question.
  for (const mark of ["stopped", "busy", "so"] as const) {
    expect(over("setup", { ...waits, mark }), mark).toBe(true)
    expect(over("day", { ...waits, mark }), mark).toBe(true)
  }
  expect(over("health", { ...waits, mark: "stopped" })).toBe(false)
})
