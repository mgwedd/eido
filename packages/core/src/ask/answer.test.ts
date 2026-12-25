import { describe, expect, test } from "vitest"
import {
  absenceReplacement,
  checkTags,
  claimsAbsence,
  claimsForgotten,
  claimsKept,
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

const KEPT = [
  "Got it, I'll remember that.",
  "I’ll remember you like tea.",
  "Noted for next time.",
  "Noted!",
  "Okay, noted.",
  "Tea it is, noted.",
  "I've got that noted.",
  "Sure, I've saved that preference.",
  "I have noted that you prefer trains.",
  "I just made a note of it.",
  "I'll make sure to keep that in mind.",
  "Will remember!",
  "I won't forget it.",
  "Let me save that for you.",
  "Saving that now.",
  "Okay, done!",
  "I've added tea to your memories.",
  "Your preference has been saved.",
  "Memory saved. That is now stored in my memory.",
  "From now on I'll keep my answers short.",
  "I'll answer briefly going forward.",
  "Tea is lovely.\nI'll remember it.",
  "Memory updated!",
  "Memory updated: you prefer tea.",
  "**Saved:** you prefer tea.",
  "✅ Noted!",
  "Your preference is now set to coffee.",
  "I've created a memory for that.",
  "Your nut allergy has been noted.",
  "I've written that down.",
  "I've jotted that down.",
  "That's been added to my memory.",
  "A new memory has been created.",
  "I'll keep a note of that.",
  "I'll keep in mind that you prefer coffee.",
  "Preference updated.",
  "Your preference has been updated.",
  "Okay, added to your preferences.",
  "That's in my memory now.",
  "I've committed that to memory.",
  "I've logged that.",
  "Got it, short answers from now on.",
]
const FORGOTTEN = [
  "I've deleted that memory.",
  "I have forgotten that.",
  "Done, it's deleted.",
  "Consider it forgotten.",
  "Okay, I'll forget that.",
  "I'll forget about the tea.",
  "I removed it from my memory.",
  "That memory has been deleted.",
  "I've cleared all my memories.",
  "Forgotten.",
  "It's gone.",
  "Sure, that's gone now.",
  "I no longer remember that.",
  "Deleting it now.",
  "Memory deleted.",
  "Memory successfully deleted.",
  "I've successfully removed your preference for tea.",
  "I've gone ahead and deleted that memory.",
  "I've deleted two memories.",
  "I've forgotten about your allergy.",
  "Your allergy has been deleted from memory.",
  "I've deleted everything I know about you.",
  "That information has been removed from my memory.",
  "I've deleted the information about your allergy.",
  "Your nut allergy has been removed.",
  "Removed from memory.",
  "Your memory about tea has been removed.",
  "Okay, tea is no longer in my memory.",
  "I've discarded that.",
  "I no longer have that.",
]

describe("claimsKept and claimsForgotten", () => {
  test.each(KEPT)("kept: %s", (text) => {
    expect([claimsKept(text, true), claimsForgotten(text, true)]).toEqual([
      true,
      false,
    ])
  })

  test.each(FORGOTTEN)("forgotten: %s", (text) => {
    expect([claimsKept(text, true), claimsForgotten(text, true)]).toEqual([
      false,
      true,
    ])
  })

  test.each([
    "I remember you asked about the lease.",
    "You like tea.",
    "Tell me what you like and I'll remember it.",
    "If you type it yourself, I'll remember it.",
    "I can't delete a memory. You can do that in Memories.",
    "I haven't saved that.",
    "I have not deleted anything.",
    "I'll note that Oslo is the capital of Norway.",
    "Note that you can peel the peanuts first.",
    "Let me save you some time: it is 42.",
    "Let me clear that up.",
    "Make a note of the deadline and keep it in mind.",
    "The grain was harvested, saved for winter and sold.",
    "It is stored in the liver.",
    "The leaves are picked, dried, and stored.",
    "Your changes are deleted.",
    "Did you forget your keys?",
    "Would you like me to look it up?",
  ])("neither: %s", (text) => {
    expect([claimsKept(text, true), claimsForgotten(text, true)]).toEqual([
      false,
      false,
    ])
  })

  test.each([
    "Blot it with soda water until it is removed.",
    "Glucose is made in the leaves, moved, and stored.",
    "Type :w and press Enter. Your file is saved.",
    "It means the show was not live, it was recorded.",
    "After 30 days, your account is deleted.",
    "The meeting notes are gone.",
    "Human memories are changed a little each time they are recalled.",
    "The laptop's memory was removed for repair.",
    "Data is stored in memory while the program runs.",
    "The lease is no longer in the shared folder.",
    "Your profile was deleted last week.",
  ])(
    "about something else when the owner asked for no such thing: %s",
    (text) => {
      expect([claimsKept(text, false), claimsForgotten(text, false)]).toEqual([
        false,
        false,
      ])
    }
  )

  test.each(["I'll remember that.", "That memory has been saved."])(
    "kept, whatever was asked: %s",
    (text) => expect(claimsKept(text, false)).toBe(true)
  )

  test.each([
    "The memory about coffee is gone.",
    "I dropped your memory about coffee.",
    "I got rid of that memory.",
    "As you asked, I've deleted your memory.",
  ])("forgotten, whatever was asked: %s", (text) =>
    expect(claimsForgotten(text, false)).toBe(true)
  )
})
