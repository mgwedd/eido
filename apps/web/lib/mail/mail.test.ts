import type { CoreApiReplyPreparation } from "@eido/schemas"
import { describe, expect, test } from "vitest"
import { archiveCount, archiveEnd, archiveLabel } from "./archive"
import { mailUrl, NO_FILTERS, readLocation } from "./filters"
import { draftParts, hasGap } from "./gaps"
import {
  answerBy,
  byDay,
  dueLabel,
  messageDay,
  preparationFailure,
  relatedReason,
  relatedTitle,
  shortDay,
  waitingAge,
} from "./labels"
import { intentStanding, replyEnd } from "./reply"

// A Wednesday.
const NOW = new Date(2026, 11, 9, 23, 30)

describe("the address", () => {
  test("keeps every filter and the open item through a reload", () => {
    const filters = {
      ...NO_FILTERS,
      q: "roof & gutter ",
      account: "a+b@example.invalid",
      from: "2026-12-01",
      unread: true,
    }
    const url = mailUrl({ filters, doc: "abc" })
    expect(url).toBe(
      "/mail?q=roof+%26+gutter+&account=a%2Bb%40example.invalid&from=2026-12-01&unread=1&doc=abc"
    )
    expect(readLocation(new URL(url, "http://x.invalid").searchParams)).toEqual(
      { filters, doc: "abc" }
    )
  })

  test("drops a date that is not a day, and a flag that is not set", () => {
    const { filters } = readLocation(
      new URLSearchParams("from=yesterday&unread=0")
    )
    expect(filters.from).toBe("")
    expect(filters.unread).toBe(false)
    expect(mailUrl({ filters: NO_FILTERS, doc: null })).toBe("/mail")
  })
})

describe("gaps", () => {
  test("cuts a draft at its markers and keeps the rest exactly", () => {
    expect(draftParts("Pay by [[ add day ]].\n[[name]]")).toEqual([
      { kind: "text", text: "Pay by " },
      { kind: "gap", text: "add day" },
      { kind: "text", text: ".\n" },
      { kind: "gap", text: "name" },
    ])
  })

  test("half a marker still holds the text back", () => {
    expect(hasGap("by [[add day")).toBe(true)
    expect(hasGap("by add day]]")).toBe(true)
    expect(hasGap("by [Friday]")).toBe(false)
  })
})

describe("days", () => {
  test.each([
    ["2026-12-09", "Answer by today", "By today", "Due today"],
    ["2026-12-10", "Answer by tomorrow", "By tomorrow", "Due tomorrow"],
    ["2026-12-11", "Answer by Friday", "By Friday", "Due Dec 11"],
    ["2026-12-16", "Answer by Dec 16", "By Dec 16", "Due Dec 16"],
    ["2026-12-08", "Answer was due Dec 8", "Was due Dec 8", "Was due Dec 8"],
  ])("%s", (day, answer, by, due) => {
    expect(answerBy(day, NOW)).toBe(answer)
    expect(byDay(day, NOW)).toBe(by)
    expect(dueLabel(day, NOW)).toBe(due)
  })

  test("names the year only for a day far away", () => {
    expect(shortDay("2027-01-04", NOW)).toBe("Jan 4")
    expect(shortDay("2025-12-09", NOW)).toBe("Dec 9, 2025")
    expect(shortDay("not a day", NOW)).toBe("")
  })

  test("counts calendar days, not 24-hour spans", () => {
    const lateLastNight = new Date(2026, 11, 8, 23, 59).toISOString()
    expect(waitingAge(lateLastNight, NOW)).toBe("1 day")
    expect(messageDay(lateLastNight, NOW)).toBe("Yesterday")
    expect(waitingAge(new Date(2026, 11, 9, 0, 1).toISOString(), NOW)).toBe(
      "Today"
    )
    expect(messageDay("2026-12-09", NOW)).toBe("Today")
    expect(messageDay("2026-12-01", NOW)).toBe("Dec 1")
    expect(waitingAge(null, NOW)).toBe("")
    expect(messageDay(null, NOW)).toBe("")
  })
})

test("a related item says why, and what it is", () => {
  const item: CoreApiReplyPreparation["related"][number] = {
    documentId: "0".repeat(64),
    source: "gmail",
    title: null,
    date: "2026-11-28",
    reason: "same_subject",
    detail: "Roof",
  }
  expect(relatedTitle(item, NOW)).toBe("Untitled, Nov 28")
  expect(relatedReason(item)).toBe("Same subject")
  expect(relatedReason({ ...item, reason: "same_person" })).toBe("Same sender")
})

test("a failure with no more tries does not promise one", () => {
  expect(preparationFailure({ reason: "cut_short", willRetry: false })).toBe(
    "No drafts: the model stopped before it finished."
  )
  expect(preparationFailure(null)).toBe("No drafts.")
})

describe("archive", () => {
  test("Archive all only when it takes every message the row counts", () => {
    expect(archiveLabel({ archivable: 18, messages: 18 })).toBe("Archive all")
    expect(archiveLabel({ archivable: 20, messages: 18 })).toBe(
      "Archive all 20 in the inbox"
    )
    expect(archiveLabel({ archivable: 80, messages: 80 })).toBe(
      "Archive newest 50 of 80"
    )
    expect(archiveCount({ archivable: 80 })).toBe(50)
  })

  test("only an executed one is archived", () => {
    expect(archiveEnd("executed", 1)).toBe("Archived 1 message.")
    expect(archiveEnd("refused", 1)).toBe(
      "Approved, but the gate refused to run it. Nothing was archived."
    )
    expect(archiveEnd("unknown", 1)).toBe(
      "Approved, but not confirmed as archived yet."
    )
  })
})

describe("where a reply stands", () => {
  test("sent and saved only for a write that ran", () => {
    expect(replyEnd("messages.send", "executed")).toBe("sent")
    expect(replyEnd("email.draft", "executed")).toBe("saved")
    expect(replyEnd("email.reply", undefined)).toBe("unconfirmed")
    expect(replyEnd("email.reply", "unknown")).toBe("unknown")
  })

  test("an intent the gate already holds", () => {
    expect(intentStanding({ state: "proposed" })).toBe("waiting")
    expect(intentStanding({ state: "approved", kind: "email.reply" })).toBe(
      "unconfirmed"
    )
    expect(intentStanding({ state: "executed" })).toBe("unconfirmed")
    expect(intentStanding({ state: "rejected" })).toBe("closed")
  })
})
