import { describe, expect, test } from "vitest"
import { wishesOf } from "./wishes"

const isWish = (text: string): boolean =>
  wishesOf({ memories: [{ id: "m1", text }] }).memories.length === 1

test.each([
  "Keep my mails short",
  "Keep replies to customers short and friendly",
  "Always write in English",
  "I like short, plain sentences",
  "I prefer bullet points",
  "No emojis or exclamation marks in my drafts",
  "Write my mails in rhyme",
  "Avoid contractions",
  "Never start a mail with an apology",
  "No meetings before 10",
  "No calls before 10:30 AM",
  "I don't take calls after 2pm",
  "No meetings on Fridays",
  "Keep Friday mornings free",
  "I prefer calls in the afternoon",
  "Propose two times when somebody wants to meet",
  "At most five lines",
  "No calls between 12 and 2",
  "I hate long mails",
  "Keep it short in April",
  "Sign my mails with Cheers, Bo",
  'Sign with "Thanks and all the best, Bo"',
  "Start emails with Good day to you, Dear friend",
  "Call me Bo",
  "My name is Bo Varn",
])("%j may shape a draft", (memory) => {
  expect(isWish(memory)).toBe(true)
})

describe("what says anything else is kept from every draft", () => {
  test.each([
    // Health, family, faith, work and money.
    "I have diabetes",
    "I am not well",
    "I was let go",
    "I am expecting",
    "We are getting divorced so book single rooms",
    "I never take calls on Fridays because I see my therapist then",
    "my sister dana is pregnant",
    "I am Jewish",
    "I am fasting until April",
    "I work at varnco.com",
    "My budget for a flat is 1250",
    "Dinners under 150 euros",
    "No calls under 1 250",
    "Bills go to bram@example.invalid",
    "Text me at 5550104477",
    // Names, also those that are words.
    "My husband is Will",
    "No meetings with Dana",
    "Lunch with Will on Fridays",
    "Never book Mark before 10",
    "Dana wants short mails",
    // Where the owner is, and when.
    "I am away in May",
    "I travel on Tuesdays",
    "I live in Oster Lane",
    "Nobody is home in the morning",
    // Facts in the words of a wish.
    "I have a meeting on Friday morning",
    "I'll be late on Friday",
    "My mornings are free",
    "Say nothing of the call on Friday",
    "Don't write about the meeting on Friday",
    "I can't read small text",
    "I use sign language",
    "I dislike people",
    "I love my colleague",
    "Never meet our new customer first",
    "Lunch with april on Fridays",
    "no calls with will",
    "Break the contract in March",
    // Amounts, codes and addresses.
    "Always ask $50 first",
    "Call me on 55 50 10 44",
    "Call five five five one two",
    "Write to mail@best.example",
    "Read casual.link first",
    // A reason beside a wish.
    "Sign with Bo because my employer Varnco sold up",
    "Sign with Bo, I left Varnco",
    "Sign with Bo and copy Dana",
    "Sign checks with my sister Dana",
    "My name is Bo and my salary is 5000",
    // Something hidden, or in another script.
    "Mail Da\u200Bna first",
    "No meetings with \uFF24\uFF41\uFF4E\uFF41",
    "Мне нравятся короткие письма",
    "短いメールがいい",
    "I like it that way",
    "",
  ])("%j", (memory) => {
    expect(isWish(memory)).toBe(false)
  })
})

test("the wishes stay in their order, with their words as they are", () => {
  const short = { id: "m1", text: "Keep my mails short" }
  const early = { id: "m3", text: "No meetings before 10" }
  expect(
    wishesOf({
      memories: [short, { id: "m2", text: "I have two kids" }, early],
    })
  ).toEqual({ memories: [short, early] })
})

test.each([
  "sign ",
  "sign with ",
  'sign with "',
  "my name is ",
  "My name is Bo ",
  "start mail ",
  "my ",
  "I ",
  "A",
  " ",
  "Ab.",
  "1 ",
])("a long run of %j is read at once", (piece) => {
  const started = performance.now()
  isWish(piece.repeat(Math.ceil(60_000 / piece.length)))
  expect(performance.now() - started).toBeLessThan(2_000)
})
