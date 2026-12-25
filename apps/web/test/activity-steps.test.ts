import { describe, expect, test } from "vitest"
import type { HistoryEntry } from "../lib/activity"
import { stepOf as stepFor, type Asker } from "../lib/activity-steps"

const step = (entry: Partial<HistoryEntry>): HistoryEntry => ({
  at: "2026-10-01T10:00:00.000Z",
  from: "pending",
  to: "approved",
  actor: "approver",
  ...entry,
})

const stepOf = (entry: HistoryEntry, last: boolean, asker?: Asker) =>
  stepFor(entry, last, asker)

describe("stepOf", () => {
  test("the first step names who asked, and nobody when that is not known", () => {
    const asked = step({ from: null, to: "proposed", actor: "data-plane" })
    expect(stepOf(asked, false, "Claude").by).toBe("Claude")
    expect(stepOf(asked, false, "you").by).toBe("you")
    expect(stepOf(asked, false)).toEqual({ text: "Asked for", mark: "so" })
    // Who asked says nothing about who did the rest.
    const ran = step({ from: "approved", to: "executed", actor: "executor" })
    expect(stepOf(ran, true, "Claude").by).toBe("eido")
  })

  test("only the newest step can still wait", () => {
    const waits = step({ from: "proposed", to: "pending", actor: "policy" })
    expect(stepOf(waits, true)).toEqual({
      text: "Waits for you",
      mark: "waits",
      by: "your rules",
    })
    expect(stepOf(waits, false)).toMatchObject({
      text: "Waited for you",
      mark: "so",
    })
  })

  test("an undo is no second run, and an edit says which side of it this is", () => {
    expect(
      stepOf(
        step({
          from: "executed",
          to: "executed",
          actor: "executor",
          reason: "undone",
        }),
        true
      )
    ).toEqual({ text: "Undone", mark: "past" })
    expect(
      stepOf(step({ from: null, to: "proposed", reason: "edited" }), false).text
    ).toBe("Made by your edit")
    expect(stepOf(step({ to: "rejected", reason: "edited" }), true).text).toBe(
      "Replaced by your edit"
    )
  })

  test("one whose time was up lapsed, and nobody turned it down", () => {
    expect(
      stepOf(
        step({ to: "rejected", actor: "system", reason: "lapsed_moved_on" }),
        true
      )
    ).toEqual({
      text: "Lapsed",
      mark: "past",
      by: "eido",
      why: "The conversation moved on",
    })
  })

  test.each([
    ["renewed", "You asked for it again"],
    ["restored", "eido was put back from a backup"],
    ["wrong_tone", "Wrong tone"],
    ["other", "Other"],
    ["closed", "You closed this while it waited"],
    ["a_new_code", "Reason: a new code"],
    ["looks right", "Reason: looks right"],
  ])("the reason %s reads %s", (reason, why) => {
    expect(stepOf(step({ to: "rejected", reason }), true).why).toBe(why)
  })

  test("a step without a reason gives none", () => {
    expect(stepOf(step({}), true)).toEqual({
      text: "Approved",
      mark: "so",
      by: "you",
    })
  })
})
