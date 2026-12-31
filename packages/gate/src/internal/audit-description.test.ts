import { describe, expect, it } from "vitest"

import {
  describeCall,
  describeIntent,
  describeTransition,
} from "./audit-description"
import type { StoredCall } from "./audit-description"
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
      "lapsed_replaced",
      "Its routine made a newer one, so eido let it go",
    ],
    [
      "rejected",
      "system",
      "lapsed_routine_changed",
      "You changed or deleted its routine, so eido let it go",
    ],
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

describe("describeCall", () => {
  const groups = () => [
    {
      id: "bank",
      kind: "company" as const,
      name: "The bank",
      match: ["bank.example"],
      about: "",
      areas: [],
    },
    {
      id: "long",
      kind: "topic" as const,
      name: "A name as long as they come ".repeat(3).slice(0, 80),
      match: [],
      about: "",
      areas: [],
    },
  ]
  const call = (rest: Partial<StoredCall> = {}): string =>
    describeCall(
      {
        party: "openai",
        outcome: "started",
        items: 3,
        hidden: 0,
        rules: '["area:email"]',
        isEnd: false,
        end: "ok",
        ...rest,
      },
      groups
    )

  it("says who was asked, how much went, what was hidden and which rule let it through", () => {
    expect(call()).toBe(
      "Asked OpenAI a question with 3 items, under your rule for email"
    )
    expect(
      call({ items: 1, hidden: 1, rules: '["group:email/bank","dial"]' })
    ).toBe(
      "Asked OpenAI a question with 1 item, 1 detail hidden, under your rule for The bank in email and the main dial"
    )
    expect(call({ rules: '["area:email","area:docs","item:money"]' })).toBe(
      "Asked OpenAI a question with 3 items, under 3 rules of yours"
    )
  })

  it.each([
    ["failed:timeout", "It did not answer in time"],
    ["failed:key_refused", "It refused your key"],
    ["failed:vendor_error", "It did not answer correctly"],
    ["failed:invalid_reply", "Its answer could not be read"],
    ["failed:not_open", "Your rules changed, so it was not sent once more"],
    ["failed:stopped", "The question was stopped before it answered"],
    ["failed:another", "It did not answer"],
    [undefined, "No answer was recorded"],
  ])("says how one that ended as %s ended", (end, words) => {
    expect(call({ end })).toBe(
      `Asked OpenAI a question with 3 items, under your rule for email. ${words}`
    )
  })

  it("says that Apple's model was let answer, since the gate cannot see whether it did", () => {
    expect(
      call({
        party: "apple",
        outcome: "cleared",
        rules: '["dial"]',
        end: undefined,
      })
    ).toBe(
      "Let Apple\u2019s model answer a question with 3 items, under the main dial"
    )
  })

  it.each([
    ["not_open", "your rules do not open every item to it"],
    ["sensitive", "it was about a sensitive subject that you hide"],
    ["still_there", "a detail that you hide could not be taken out"],
    ["too_large", "there was too much text for one question"],
    ["no_model", "you have chosen no model for it"],
    ["no_key", "eido has no key for it"],
    ["rate_limited", "it was asked too often in that hour"],
    ["timeout", "its key could not be read in time"],
    ["stopped", "the question was stopped first"],
  ])("says why one was refused as %s", (reason, words) => {
    expect(
      call({ outcome: `refused:${reason}`, rules: "[]", end: undefined })
    ).toBe(`Did not ask OpenAI: ${words}`)
  })

  it("says so of a reader that is none, and leaves out a reason it has no words for", () => {
    expect(call({ party: "unknown", outcome: "refused:not_a_model" })).toBe(
      "Did not ask an outside AI: eido asks no such reader"
    )
    expect(call({ outcome: "refused:another" })).toBe("Did not ask OpenAI")
  })

  it("says of the row of the end only how it ended", () => {
    const end = { isEnd: true, end: undefined }
    expect(call({ ...end, outcome: "ok" })).toBe("OpenAI answered")
    expect(call({ ...end, outcome: "failed:timeout" })).toBe(
      "A question to OpenAI had no answer. It did not answer in time"
    )
  })

  it("fits in the page's row, whatever the owner called their rules", () => {
    const text = call({
      items: 20,
      hidden: 1999,
      rules: '["group:email/long+bank","group:docs/long"]',
      end: "failed:not_open",
    })
    expect(text.length).toBeLessThanOrEqual(200)
    expect(text).toContain("under 2 rules of yours")
  })
})
