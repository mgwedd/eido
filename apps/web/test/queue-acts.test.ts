import { describe, expect, test } from "vitest"
import {
  actOf,
  askedBriefly,
  askedText,
  waitsBecause,
  whoAsked,
} from "../lib/queue/acts"
import { FULL_INTENTS } from "./fixtures/approvals"

const act = (kind: string, rest: object) => {
  const { verb, to, done, sends } = actOf(
    kind,
    JSON.stringify({ kind, ...rest })
  )
  return [verb, to, done, sends]
}

describe("actOf", () => {
  test.each(
    Object.entries({
      "email.send": [
        "Send",
        // To, Cc and Bcc.
        "4 people",
        "Sent",
        true,
      ],
      "email.reply": ["Send", "2 people", "Sent", true],
      "email.forward": ["Forward", "books@example.invalid", "Forwarded", true],
      "email.draft": ["Save draft", "Drafts", "Saved in Drafts", false],
      "email.label": ["Label", "Gmail", "Labelled", false],
      "email.archive": ["Archive", "Gmail", "Archived", false],
      "email.markRead": ["Mark unread", "Gmail", "Marked unread", false],
      "email.sort": ["Clear", "Gmail", "Cleared", false],
      "email.trash": ["Move to trash", "Gmail", "Moved to trash", false],
      "email.untrash": ["Restore", "Gmail", "Restored", false],
      "messages.send": ["Send", "Sam Rivera", "Sent", true],
      "calendar.create": [
        "Add and invite",
        "guest@yard.example.invalid",
        "Invited guest@yard.example.invalid",
        true,
      ],
      "calendar.edit": [
        "Change event",
        "crew@example.invalid",
        "Changed",
        true,
      ],
      "calendar.delete": ["Cancel event", "Your calendar", "Cancelled", true],
      "reminder.create": ["Add reminder", "Reminders", "Added", false],
      "apple.event_create": ["Add event", "Apple Calendar", "Added", false],
      "apple.event_update": [
        "Change event",
        "Apple Calendar",
        "Changed",
        false,
      ],
      "apple.reminder_create": ["Add reminder", "Reminders", "Added", false],
      "apple.reminder_complete": ["Complete", "Reminders", "Completed", false],
      "things.add_todo": ["Add to-do", "Things", "Added", false],
      "things.update_todo": ["Change to-do", "Things", "Changed", false],
      "things.schedule_todo": ["Schedule", "Things", "Scheduled", false],
      "things.complete_todo": ["Complete", "Things", "Completed", false],
      "things.cancel_todo": ["Cancel to-do", "Things", "Cancelled", false],
      "things.add_project": ["Add project", "Things", "Added", false],
      "file.create": ["Create file", "Documents", "Created", false],
      "file.rename": [
        "Rename",
        "Desktop",
        "Renamed to Slip lease 2027.pdf",
        false,
      ],
      "file.move": ["Move", "Archive", "Moved to Leases/a.pdf", false],
      "file.delete": ["Move to trash", "Downloads", "Moved to trash", false],
      "confirm.field": ["Confirm", "Your records", "Confirmed", false],
    } satisfies Record<
      keyof typeof FULL_INTENTS,
      [verb: string, to: string, done: string, sends: boolean]
    >)
  )("%s", (kind, words) => {
    expect(act(kind, FULL_INTENTS[kind as keyof typeof FULL_INTENTS])).toEqual(
      words
    )
  })

  test("words follow the payload where it leaves something out", () => {
    expect(act("email.archive", { args: {} })[1]).toBe("Your mailbox")
    expect(act("email.markRead", { args: { read: true } })[0]).toBe("Mark read")
    // Mail that only gets a label or is marked read stays where it is.
    expect(
      act("email.sort", {
        connector: "gmail",
        args: {
          listSha256: "ab".repeat(32),
          count: 3,
          groups: [
            { name: "Later", count: 3, change: { to: "stay", read: true } },
          ],
        },
      })
    ).toEqual(["Update", "Gmail", "Updated", false])
    expect(act("calendar.create", { args: { guests: [] } })).toEqual([
      "Add",
      "Your calendar",
      "Added",
      true,
    ])
    expect(act("calendar.edit", { args: {} })[1]).toBe("Your calendar")
    expect(act("file.delete", { args: {} })[1]).toBe("Your folder")
  })

  test("the line counts each person once, and names one who is alone", () => {
    const to = (args: object, kind = "email.send") => act(kind, { args })[1]
    expect(to({ to: ["a@x.invalid"], cc: ["a@x.invalid"] })).toBe("a@x.invalid")
    expect(to({ to: ["a@x.invalid"], bcc: ["b@x.invalid"] })).toBe("2 people")
    expect(to({ to: "a@x.invalid" }, "messages.send")).toBe("a@x.invalid")
    const guests = ["a@x.invalid", "b@x.invalid", "c@x.invalid"]
    expect(act("calendar.create", { args: { guests } }).slice(1, 3)).toEqual([
      "3 people",
      "Invited a@x.invalid and 2 more",
    ])
  })

  test("a kind this version does not know is approved by its own name", () => {
    expect(act("lights.dim", { args: { level: 40 } })).toEqual([
      "Approve",
      "lights.dim",
      "Done",
      false,
    ])
    expect(act("lights.dim", { connector: "gmail" })[1]).toBe("Gmail")
    expect(actOf("lights.dim", "not json").verb).toBe("Approve")
  })
})

test("who asked comes from what the gate says about the proposal", () => {
  expect(whoAsked({ origin: "reactive", rationaleFrom: "gate" })).toBe(
    "Claude asked"
  )
  expect(whoAsked({ origin: "reactive" })).toBe("You asked")
  expect(whoAsked({ origin: "proactive" })).toBe("eido suggests it")
  expect(whoAsked({ origin: "task" })).toBe("eido suggests it")
  expect(
    whoAsked({ origin: "task", routine: { id: "note", name: "Note" } })
  ).toBe("Your routine asked")
})

test("a row says when only for what was asked before today", () => {
  const now = new Date("2026-10-18T12:00:00")
  const at = (createdAt: string) =>
    askedBriefly({ origin: "reactive", createdAt }, now)
  expect(at("2026-10-18T09:04:00")).toBe("You asked")
  expect(at("2026-10-17T09:04:00")).toMatch(/^You asked, yesterday, 9:04\sAM$/)
})

test("each kind says why it waits, and one without a reason of its own that the owner approves it", () => {
  expect(waitsBecause("file.rename")).toBe("It changes your files.")
  expect(waitsBecause("calendar.edit")).toBe(
    "Guests may be told. A guest who is added gets the whole event: title, place, notes and time."
  )
  expect(waitsBecause("calendar.delete")).toBe(
    "Guests may be told that it is cancelled."
  )
  expect(waitsBecause("email.sort")).toBe("It changes many emails at once.")
  expect(waitsBecause("things.add_todo")).toBe(
    "You approve this kind of change yourself."
  )
})

test.each([
  ["2026-10-18T09:04:00", "Claude asked, 9:04 AM"],
  ["2026-10-17T09:04:00", "Claude asked, yesterday, 9:04 AM"],
  ["2026-10-16T09:04:00", "Claude asked, Oct 16, 9:04 AM"],
])("who asked and when, for one from %s", (createdAt, text) => {
  expect(
    askedText(
      { origin: "reactive", rationaleFrom: "gate", createdAt },
      new Date("2026-10-18T12:00:00")
    ).replace(/\u202F/g, " ")
  ).toBe(text)
})
