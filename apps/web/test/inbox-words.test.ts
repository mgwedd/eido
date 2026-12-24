import type { GateMailSortStatus, MailSortChange } from "@eido/schemas"
import { describe, expect, test } from "vitest"
import {
  announcement,
  changeWords,
  clearWords,
  emails,
  outcomeWords,
  percent,
  runningWords,
  skippedWords,
  undoUntilWords,
} from "../lib/inbox/words"
import { finished, sortStatus } from "./fixtures/inbox"

const archive: MailSortChange = { to: "archive", read: true }
const stayLabel: MailSortChange = { to: "stay", label: "Travel", read: false }

test("a number of emails reads as words", () => {
  expect([emails(1), emails(4_812)]).toEqual(["1 email", "4,812 emails"])
})

test.each<[MailSortChange, string]>([
  [archive, "Archive, mark read"],
  [
    { to: "archive", label: "Receipts", read: false },
    "Archive, label “Receipts”",
  ],
  [{ to: "folder", folder: "Trips", read: true }, "Move to “Trips”, mark read"],
  [stayLabel, "Keep in inbox, label “Travel”"],
  [{ to: "stay", read: false }, "Stays"],
  // Names that try to read on as part of the sentence, one with quotes of its own.
  [
    { to: "folder", folder: "Old, keep in inbox", read: true },
    "Move to “Old, keep in inbox”, mark read",
  ],
  [
    { to: "archive", label: 'Old”, keep in inbox, label "A“', read: false },
    "Archive, label “Old', keep in inbox, label 'A'”",
  ],
])("%j says everything it does", (change, words) => {
  expect(changeWords(change)).toBe(words)
})

describe("the button says how many leave the inbox and how many do not", () => {
  test("all of them leave", () => {
    expect(
      clearWords([
        { count: 1, change: archive },
        { count: 4_811, change: archive },
      ])
    ).toBe("Clear 4,812 emails")
  })
  test("some keep their place", () => {
    expect(
      clearWords([
        { count: 4_000, change: archive },
        { count: 812, change: stayLabel },
      ])
    ).toBe("Clear 4,000 emails, update 812 in place")
  })
  test("none leaves", () => {
    expect(clearWords([{ count: 1, change: stayLabel }])).toBe(
      "Update 1 email in place"
    )
  })
})

describe("outcomeWords", () => {
  test("a run that left some alone", () => {
    expect(outcomeWords(finished("s"))).toBe(
      "4,800 cleared, 12 left as they were"
    )
  })
  test("mail that only got a label is not called cleared", () => {
    const status = sortStatus("s", { state: "done" }, [
      { name: "Travel", count: 30, change: stayLabel },
    ])
    expect(outcomeWords(status)).toBe("30 updated in place")
  })
  test("a run that changed nothing", () => {
    expect(outcomeWords(sortStatus("s", { state: "failed" }))).toBe(
      "Nothing was changed"
    )
  })
  test("an undo that found some of them elsewhere", () => {
    const status = { ...finished("s"), state: "undone", undone: 4_790 } as const
    expect(outcomeWords(status)).toBe(
      "4,790 put back, 10 left where they are now"
    )
    expect(outcomeWords({ ...status, undone: 4_800 })).toBe("4,800 put back")
  })
})

test("each reason has its own words", () => {
  const reasons = [
    "gone",
    "moved",
    "sender_changed",
    "starred",
    "refused",
    "stopped",
  ] as const
  expect(
    skippedWords(reasons.map((reason, index) => ({ reason, count: index + 1 })))
  ).toEqual([
    "1 no longer in the inbox",
    "2 moved since",
    "3 from another sender",
    "4 starred since",
    "5 refused by the mailbox",
    "6 not reached before Stop",
  ])
})

test("undo has a last day", () => {
  expect(undoUntilWords("2027-01-23T12:00:00.000Z")).toBe("Undo until Jan 23")
})

describe("a batch under way", () => {
  const run = (more: Partial<GateMailSortStatus>) => sortStatus("s", more)

  test("percent counts what was left alone as dealt with", () => {
    expect(
      percent(
        run({
          state: "running",
          done: 2_400,
          skipped: [{ reason: "gone", count: 6 }],
        })
      )
    ).toBe(50)
    expect(percent(run({ state: "undoing", done: 200, undone: 50 }))).toBe(25)
    expect(percent(run({ state: "running", total: 0 }))).toBe(0)
  })

  test("the line says where it is", () => {
    expect(runningWords(run({ state: "running", done: 1_204 }), "Gmail")).toBe(
      "1,204 of 4,812"
    )
    expect(runningWords(run({ state: "paused" }), "Gmail")).toBe(
      "Waiting for Gmail"
    )
    expect(
      runningWords(run({ state: "undoing", done: 90, undone: 40 }), "Gmail")
    ).toBe("Putting back 40 of 90")
  })

  test("a screen reader hears each quarter once, not every number", () => {
    const at = (done: number) =>
      announcement(run({ state: "running", done }), "Gmail")
    expect(at(1_300)).toBe("Clearing Gmail, 25% done")
    expect(at(2_300)).toBe(at(1_300))
    expect(at(2_500)).toBe("Clearing Gmail, 50% done")
  })

  test("it hears the other states too, and nothing while one waits", () => {
    expect(
      announcement(run({ state: "undoing", done: 100, undone: 80 }), "Gmail")
    ).toBe("Putting mail back in Gmail, 75% done")
    expect(announcement(run({ state: "paused" }), "Gmail")).toBe(
      "Waiting for Gmail"
    )
    expect(announcement(finished("s"), "Gmail")).toBe(
      "Gmail: 4,800 cleared, 12 left as they were"
    )
    expect(announcement(run({ state: "waiting" }), "Gmail")).toBe("")
  })
})
