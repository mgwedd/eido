import { describe, expect, test } from "vitest"
import {
  absenceReplacement,
  checkTags,
  claimsAbsence,
  claimsOwnerData,
  coverageLabel,
  formatCount,
  noMatchAnswer,
  substitutePlaceholders,
} from "./answer"

describe("coverageLabel", () => {
  test("uses thousands separators", () => {
    expect(coverageLabel(6, 1284)).toBe(
      "read 6 of 1,284 matching messages in full"
    )
    expect(formatCount(1234567)).toBe("1,234,567")
  })
})

describe("noMatchAnswer and absenceReplacement", () => {
  test("quote the terms and format the counts", () => {
    expect(noMatchAnswer(["acme", "q3 report"], 12034)).toBe(
      'No match found for "acme", "q3 report" in 12,034 indexed messages.'
    )
    expect(noMatchAnswer(["hello"], 0)).toBe(
      "Nothing is indexed yet, so there is nothing to search."
    )
    expect(absenceReplacement(1500)).toBe(
      "No match found in the 1,500 messages read in full."
    )
  })

  test("a collection's no-match names the collection, not the index", () => {
    expect(noMatchAnswer(["acme"], 1, "collection")).toBe(
      'No match found for "acme" in this collection\'s 1 document.'
    )
    expect(noMatchAnswer(["acme", "lease"], 2400, "collection")).toBe(
      'No match found for "acme", "lease" in this collection\'s 2,400 documents.'
    )
    expect(noMatchAnswer(["acme"], 0, "collection")).toBe(
      "This collection has no indexed documents, so there is nothing to search."
    )
  })
})

describe("substitutePlaceholders", () => {
  test("replaces every placeholder, repeated ones included, and leaves other braces", () => {
    expect(
      substitutePlaceholders(
        "{matches} found, {read} read, {searched} searched, {matches} again, {other}",
        { matches: 1284, read: 6, searched: 20000 }
      )
    ).toBe("1,284 found, 6 read, 20,000 searched, 1,284 again, {other}")
  })
})

describe("checkTags", () => {
  const pack = new Set(["M1", "M2", "M3"])

  test("keeps real tags, drops invented ones with the space before them", () => {
    expect(
      checkTags("Paid [M1], not [M9]. Later [M2][M12] and [M9] again.", pack)
    ).toEqual({
      text: "Paid [M1], not. Later [M2] and again.",
      cited: ["M1", "M2"],
      dropped: ["M9", "M12"],
    })
  })

  test("a leading invented tag leaves no leading space", () => {
    expect(checkTags("[M7] Paid on Monday [M3].", pack)).toEqual({
      text: "Paid on Monday [M3].",
      cited: ["M3"],
      dropped: ["M7"],
    })
  })

  test("a zero-padded tag is not a pack tag", () => {
    expect(checkTags("See [M01].", pack).dropped).toEqual(["M01"])
  })

  test("text with no tags is unchanged", () => {
    expect(checkTags("No tags here.", pack)).toEqual({
      text: "No tags here.",
      cited: [],
      dropped: [],
    })
  })
})

describe("claimsAbsence", () => {
  test.each([
    "This never happened.",
    "The payment never occurred",
    "The meeting never took place.",
    "It did not happen.",
    "That didn't occur.",
    "The call hasn't taken place",
    "The refund doesn't exist.",
    "The meeting has never been held.",
    "There is no such invoice.",
    "Nothing like that ever happened.",
  ])("%s", (text) => {
    expect(claimsAbsence(text)).toBe(true)
  })

  test.each([
    "No match found for the invoice.",
    "The meeting happened on Monday [M1].",
    "The invoice was paid [M2].",
  ])("not: %s", (text) => {
    expect(claimsAbsence(text)).toBe(false)
  })
})

describe("claimsOwnerData", () => {
  test.each([
    // a count of the owner's items
    "You have 3 unread emails.",
    "There are two meetings tomorrow.",
    "I see 1,284 messages from the landlord.",
    "There are no new messages.",
    "Several overdue to-dos are waiting.",
    // "you N" figures
    "You've got 12 waiting.",
    "You received a new email from the bank.",
    "You have a meeting at noon.",
    // what a store holds
    "Your inbox is empty.",
    "Your calendar shows a dentist visit on Friday.",
    "Your files contain the passport scan.",
    // a particular item
    "Your next meeting is with the accountant.",
    "Your last email from the landlord mentioned the lease.",
    // a count placeholder only a search answer fills in
    "{matches} messages mention it.",
  ])("%s", (text) => {
    expect(claimsOwnerData(text)).toBe(true)
  })

  test.each([
    // the capability registry, as a chat reply would say it
    "I can search and read your mail.",
    "I can look up your calendar events and reminders.",
    "I can search and read your indexed files and documents.",
    "I can look up your Things to-dos.",
    "For example: Which to-dos are due this week?",
    // plain conversation
    "Hi! How can I help today?",
    "You're welcome.",
    "Would you like me to search your mail for that?",
    "I can check your calendar for Friday if you ask me to search.",
  ])("not: %s", (text) => {
    expect(claimsOwnerData(text)).toBe(false)
  })
})
