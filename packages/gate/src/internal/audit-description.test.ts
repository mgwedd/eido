import { describe, expect, it } from "vitest"

import { describeIntent, describeTransition } from "./audit-description"
import { sample } from "./test-fixtures"

const json = (value: unknown) => JSON.stringify(value)

describe("describeIntent", () => {
  it("counts the messages and names the connector for mark read", () => {
    const intent = sample("email.markRead", {
      messageIds: ["a", "b", "c", "d"],
      read: true,
    })
    expect(describeIntent(json({ ...intent, connector: "gmail" }))).toBe(
      "Marked 4 messages read in Gmail"
    )
  })

  it("says unread when the flag is cleared, singular for one message", () => {
    const intent = sample("email.markRead", { messageIds: ["a"], read: false })
    expect(describeIntent(json({ ...intent, connector: "gmail" }))).toBe(
      "Marked 1 message unread in Gmail"
    )
  })

  it("leaves the connector out when it is not a known one", () => {
    const intent = sample("email.archive", { messageIds: ["a", "b"] })
    expect(describeIntent(json({ ...intent, connector: "other-mail" }))).toBe(
      "Archived 2 messages"
    )
  })

  it("never repeats message ids or other args in the sentence", () => {
    const intent = sample("email.trash", { messageIds: ["secret-id-77"] })
    expect(describeIntent(json(intent))).toBe("Moved 1 message to trash")
  })

  it("describes a Things to-do without its title", () => {
    const intent = sample("things.add_todo", { title: "Call the landlord" })
    expect(describeIntent(json(intent))).toBe("Added a to-do in Things")
  })

  it("describes a to-do placed in a project or an area without the id", () => {
    for (const placement of [
      { project: "Pr0jectIdAbCdEfGhIjKlM" },
      { area: "Ar3aIdAbCdEfGhIjKlMnOp" },
    ]) {
      const intent = sample("things.add_todo", {
        title: "Call the landlord",
        ...placement,
      })
      expect(describeIntent(json(intent))).toBe("Added a to-do in Things")
    }
  })

  it.each([
    ["email.label", "Changed labels on 1 message"],
    ["email.untrash", "Restored 1 message from trash"],
    ["things.complete_todo", "Completed a to-do in Things"],
    ["things.cancel_todo", "Cancelled a to-do in Things"],
    ["things.update_todo", "Updated a to-do in Things"],
    ["things.schedule_todo", "Scheduled a to-do in Things"],
    ["things.add_project", "Added a project in Things"],
    ["reminder.create", "Added a reminder"],
    ["email.draft", "Saved an email draft"],
    ["email.send", "Sent an email"],
    ["email.reply", "Replied to an email"],
    ["email.forward", "Forwarded an email"],
    ["calendar.create", "Sent a calendar invitation"],
    ["calendar.edit", "Changed a calendar event"],
    ["calendar.delete", "Cancelled a calendar event"],
    ["apple.event_create", "Added an event in Apple Calendar"],
    ["apple.event_update", "Changed an event in Apple Calendar"],
    ["apple.reminder_create", "Added a reminder in Apple Reminders"],
    ["apple.reminder_complete", "Completed a reminder in Apple Reminders"],
    ["messages.send", "Sent a text message"],
    ["file.create", "Created a file"],
    ["file.rename", "Renamed a file"],
    ["file.move", "Moved a file"],
    ["file.delete", "Moved a file to eido's trash"],
    ["confirm.field", "Confirmed a detail from a document"],
  ] as const)("describes %s", (kind, sentence) => {
    expect(describeIntent(json(sample(kind)))).toBe(sentence)
  })

  it.each([
    [undefined, "Cleared 4,812 emails in Proton Mail"],
    [
      '{"done":4800,"skipped":{"gone":12}}',
      "Cleared 4,800 emails in Proton Mail",
    ],
    ['{"done":1}', "Cleared 1 email in Proton Mail"],
    ["not json", "Cleared 4,812 emails in Proton Mail"],
    [
      '{"done":10,"partly":6,"skipped":{"refused":6}}',
      "Cleared 10 emails in Proton Mail",
    ],
    [
      '{"done":0,"partly":6,"skipped":{"refused":6}}',
      "Changed 6 emails in Proton Mail, and moved none",
    ],
  ])("counts what a cleared inbox came to, from %s", (result, sentence) => {
    const intent = {
      ...sample("email.sort", { count: 4812 }),
      connector: "proton-mail",
    }
    expect(describeIntent(json(intent), result)).toBe(sentence)
  })

  it("returns undefined for text that is not an intent", () => {
    expect(describeIntent("not json")).toBeUndefined()
    expect(describeIntent(json({ kind: "email.archive" }))).toBeUndefined()
  })
})

describe("describeTransition", () => {
  it.each([
    ["pending", "policy", null, "Asked for your approval"],
    ["approved", "approver", null, "You approved it"],
    ["approved", "policy", null, "Allowed by your rules"],
    ["rejected", "approver", "wrong_content", "You rejected it"],
    ["rejected", "approver", "edited", "Replaced by your edit"],
    ["rejected", "policy", "no_writer", "Not allowed by eido's rules"],
    [
      "rejected",
      "system",
      "approval_mismatch",
      "Stopped, because it no longer matched what was shown",
    ],
    ["rejected", "policy", "closed", "Not allowed by your rules"],
    [
      "rejected",
      "system",
      "already_again",
      "Asked for again meanwhile, so eido let this one go",
    ],
    [
      "rejected",
      "system",
      "closed",
      "Your rules no longer let this be done, so eido let it go",
    ],
    [
      "rejected",
      "system",
      "todo_completed",
      "Already done in Things, so eido let it go",
    ],
    [
      "rejected",
      "system",
      "reminder_completed",
      "Already done in Apple Reminders, so eido let it go",
    ],
    [
      "rejected",
      "system",
      "sort_replaced",
      "Replaced by a newer choice of what to clear",
    ],
    [
      "rejected",
      "system",
      "lapsed_waited",
      "It waited too long, so eido let it go",
    ],
    [
      "rejected",
      "system",
      "lapsed_event_began",
      "The event has begun, so eido let it go",
    ],
    [
      "failed",
      "executor",
      "lapsed_moved_on",
      "The conversation moved on, so eido let it go",
    ],
    ["proposed", "approver", "renewed", "You asked for it again"],
    [
      "executed",
      "approver",
      "owner_resolved_happened",
      "You said that it went through",
    ],
    [
      "failed",
      "approver",
      "owner_resolved_not_happened",
      "You said that it did not go through",
    ],
  ] as const)("says who moved a change to %s (%s, %s)", (to, by, why, text) => {
    expect(describeTransition(to, by, why)).toBe(text)
  })

  it("leaves a move it has no sentence for to the action's label", () => {
    expect(describeTransition("executed", "executor", null)).toBeUndefined()
    expect(describeTransition("failed", "executor", "gone")).toBeUndefined()
    expect(describeTransition("proposed", "data-plane", null)).toBeUndefined()
  })
})
