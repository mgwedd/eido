import { describe, expect, test } from "vitest"
import { LAPSE_REASONS } from "@eido/schemas"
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

  test("what eido let go by itself was not turned down, and says why", () => {
    expect(
      stepOf(
        step({ to: "rejected", actor: "system", reason: "restored" }),
        true
      )
    ).toEqual({
      text: "Let go",
      mark: "past",
      by: "eido",
      why: "eido was put back from a backup",
    })
  })

  test.each([
    // Why a change was made, let go or not allowed.
    ...["renewed", "resent", "restored", "closed", "already_again"],
    ...["todo_completed", "todo_canceled", "reminder_completed"],
    ...["wrong_recipient", "wrong_content", "wrong_tone", "wrong_time"],
    ...["not_needed", "other", "approval_mismatch", "no_writer"],
    ...["unknown_kind", "no_operation", "ambiguous_operation"],
    ...["manifest_forbidden", "connector_disabled", "root_not_allowed"],
    ...["event_not_found", "conversation_not_allowed"],
    ...["conversation_not_found", "conversation_not_direct"],
    ...["participants_changed", "service_changed"],
    ...Object.keys(LAPSE_REASONS),
    // Why an approved one did not go through, or an undo.
    ...["hash_mismatch", "not_started", "connector_unavailable"],
    ...["changed_during_execution", "upstream_error", "undelivered"],
    ...[
      "sender_changed",
      "message_id_shared",
      "event_changed",
      "item_changed",
      "item_unreadable",
    ],
    ...["old_text_not_kept", "automation_denied", "unknown_script"],
    ...["unknown_op", "invalid_request", "invalid_inverse"],
    ...["owner_resolved_happened", "owner_resolved_not_happened"],
    ...["bad_request", "invalid_path", "root_changed", "not_found", "exists"]
      .concat("not_a_directory", "symlink", "io", "unsupported")
      .concat("content_changed", "root_not_approved", "helper_failed")
      .map((code) => `file_${code}`),
  ])("%s, which the gate writes, reads as a sentence", (reason) => {
    const { why } = stepOf(step({ to: "failed", reason }), true)
    expect(why).toMatch(/^(?:[A-Z]|eido )/)
    expect(why).not.toMatch(/^Reason: |_/)
  })

  test("a step whose code says what it was needs no reason beside it", () => {
    const read = (entry: Partial<HistoryEntry>) => {
      const { text, why } = stepOf(step(entry), true)
      return [text, why]
    }
    const reason = "outcome_unknown"
    expect(read({ from: "approved", reason })).toEqual([
      "May not have gone through",
      undefined,
    ])
    expect(read({ from: "executed", to: "executed", reason })).toEqual([
      "May not have been undone",
      undefined,
    ])
    expect(
      read({ from: "failed", to: "failed", reason: "altered_discarded" })
    ).toEqual(["Discarded", undefined])
  })

  test("an undo that failed is not read as one that worked", () => {
    expect(
      stepOf(
        step({
          from: "executed",
          to: "executed",
          actor: "executor",
          reason: "upstream_error",
        }),
        true
      )
    ).toEqual({
      text: "Could not be undone",
      mark: "stopped",
      by: "eido",
      why: "The app did not confirm it",
    })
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
