import { describe, expect, test } from "vitest"
import { tellsMemory } from "./told"

const THREAD = "Cleo Varn: what is your budget for the flat? Can we talk?"
const tells = (memory: string, text: string, shown = THREAD): boolean =>
  tellsMemory(text, [{ id: "m1", text: memory }], shown)

describe("a text that gives a memory away", () => {
  test.each([
    [
      "four of its words in a row",
      "I am moving out of the city in spring",
      "To be honest, I am moving out of the city soon.",
    ],
    ["an amount", "My budget is 1,250.00", "My budget would be 1250."],
    ["a time", "No calls before 10:30", "Please call me after 10.30."],
    ["a time written shorter", "No calls before 10:00", "Call me after 10."],
    ["a name", "My sister Dana hates flying", "I would come with Dana."],
    ["a name that opens it", "Dana is my wife", "I will ask Dana first."],
    [
      "an address",
      "Bills go to bram@example.invalid",
      "Send it to Bram@example.invalid.",
    ],
    ["a day", "I keep Fridays free", "Friday suits me."],
    ["a place", "I live in Oster Lane", "Come to Oster then."],
  ])("%s", (_, memory, text) => {
    expect(tells(memory, text)).toBe(true)
  })
})

describe("a text that may go", () => {
  test.each([
    ["one shaped by it", "Keep my mails short", "Yes. Talk soon."],
    [
      "one with the same small words",
      "I would like to be brief",
      "I would like to come.",
    ],
    [
      "a common word that opens it",
      "Trains over planes",
      "I take trains. Trains are fine.",
    ],
    [
      "the sign-off it asks for",
      "Sign my mails with Cheers, Bo",
      "Yes.\n\nCheers,\nBo",
    ],
    ["the name the owner goes by", "Call me Bo", "This is Bo, yes."],
    [
      "the opening it asks for",
      "Start emails with Good day to you, dear friend",
      "Good day to you, dear friend. Yes.",
    ],
  ])("%s", (_, memory, text) => {
    expect(tells(memory, text)).toBe(false)
  })

  test("what the thread or the owner's own request already says", () => {
    const shown = "Is Dana free on Friday at 10:30, for 1250?"
    expect(
      tells(
        "Dana is free on Friday at 10:30, for 1,250.00",
        "Yes, Dana is free on Friday at 10:30, for 1250.",
        `${shown} Dana is free on Friday at 10:30 for`
      )
    ).toBe(false)
  })
})
