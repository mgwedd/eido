import { describe, expect, test } from "vitest"
import type { HistoryEntry } from "../lib/activity"
import { stepOf } from "../lib/activity-steps"

const step = (entry: Partial<HistoryEntry>): HistoryEntry => ({
  at: "2026-10-01T10:00:00.000Z",
  from: "pending",
  to: "approved",
  actor: "approver",
  ...entry,
})

describe("stepOf", () => {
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

  test.each([
    ["wrong_tone", "Wrong tone"],
    ["other", "Other"],
    ["closed", "You closed this while it waited"],
    ["a_new_code", "Reason: a new code"],
    ["looks right", "Reason: looks right"],
  ])("the reason %s reads %s", (reason, why) => {
    expect(stepOf(step({ to: "rejected", reason }), true).why).toBe(why)
  })

  test("one whose time was up lapsed, and nobody turned it down", () => {
    expect(
      stepOf(
        step({ to: "rejected", actor: "system", reason: "lapsed_waited" }),
        true
      )
    ).toEqual({
      text: "Lapsed",
      mark: "past",
      by: "eido",
      why: "It waited too long",
    })
    expect(
      stepOf(step({ from: null, to: "proposed", reason: "renewed" }), false).why
    ).toBe("You asked for it again")
  })

  test("a step without a reason gives none", () => {
    expect(stepOf(step({}), true)).toEqual({
      text: "Approved",
      mark: "so",
      by: "you",
    })
  })
})
