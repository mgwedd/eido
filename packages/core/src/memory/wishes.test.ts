import { describe, expect, test } from "vitest"
import { wantsText, wishesOf } from "./wishes"

const isWish = (text: string): boolean =>
  wishesOf({ memories: [{ id: "m1", text }] }).memories.length === 1

test.each([
  "Keep my mails short",
  "Keep replies to customers short and friendly",
  "Always write in English",
  "Write to me in plain English",
  "I like short, plain sentences",
  "I prefer bullet points",
  "I hate long mails",
  "Prefer short emails",
  "Shorter emails, please",
  "Be brief",
  "No emojis",
  "No em dashes",
  "Never use emojis in my drafts",
  "Avoid contractions",
  "Write my mails in rhyme",
  "Never start mails with Dear",
  "Keep emails under 100 words",
  "At most five lines",
  "Please don't use slang, and keep it friendly",
  "Keep my mails short. No emojis.",
  "No meetings before 10",
  "No calls before 10:30 AM",
  "No calls before 10 a.m. on Mondays",
  "No calls between 12:30 and 13:30",
  "I don't take calls after 2pm",
  "Don't book meetings before 10",
  "No meetings on Fridays",
  "No meetings on Friday afternoons or Mondays",
  "I hate meetings in the evening",
  "I prefer calls in the afternoon",
  "Keep Friday mornings free",
  "Leave Fridays free",
  "Sign my mails with Cheers, Bo",
  'Sign with "Best regards, Bo"',
  "Sign off as Bo",
  "Sign my mails as Bo Varn",
  "Call me Bo, please",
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
    "Use simple English, it is not my first language",
    "Use simple English, not my first language",
    "Use short sentences, I don't read well",
    // What is done, wanted or thought, in words that wishes use too.
    "I sign off at 4 to pick up Mia from daycare",
    "I sign off at 3 on Tuesdays for chemo",
    "I don't read well, use short sentences",
    "I can not read small text",
    "I make 45 an hour",
    "Always ask 90 an hour",
    "Never take less than 90 an hour",
    "I get them every other weekend",
    "She has them every other weekend",
    "I want to give notice on Friday",
    "I want to end it all",
    "I want to break up with her",
    "I want out",
    "English is not my first language",
    "Polish is my first language",
    "Never sign off on anything from Kai",
    "Never call me when he is in",
    "Never mail them",
    "I call her every night",
    "I go out every Thursday evening",
    "I meet people every Friday evening",
    "No one is in before 6 on weekdays",
    "We need capital by the end of the year",
    "I write books",
    "I start early on Fridays",
    // Words that would be written, and are no wording.
    "Sign off emails to Kai with Love, Bo",
    "Sign off mails to Dana with love",
    "I sign as guardian for Mia Cole",
    "Close emails with regards from Bo at the Oslo cancer clinic",
    "Begin letters with news on the divorce",
    // Somebody else.
    "I don't meet Polish customers",
    "No Polish customers",
    "We don't want Polish people",
    "I don't want customers",
    "Never answer Italian clients first",
    "I hate long calls with customers",
    "Keep my colleague short",
    "Keep lunch with someone off my calendar",
    "Keep Friday evening open for lunch with somebody",
    // Words that are a name too, or a people.
    "No meetings with Jan",
    "Text Jan every night",
    "I don't take calls from April",
    "Never answer mails from June",
    "I hate Germans",
    "I hate the French",
    "No Italians",
    "I hate politics",
    "I don't want friends",
    // More than a wording, after one.
    "Sign with Bo, Mia has cancer",
    "Sign my mails with Bo after the divorce",
    "Sign my mails with Bo during chemo",
    "Sign my mails with Bo: Dana left me",
    "Sign mails with Bo for the cancer clinic",
    "Never sign with Varnco",
    "Sign with Varnco",
    "Begin letters with Dear, Robert died in May",
    // A name that is somebody else's, or none.
    "End my texts with Mia",
    "Always finish the letters with Dana",
    "Always sign off with Kai",
    "Sign the letters with Dana",
    "Call me Mia's Mom",
    "Sign off as Mia's Dad",
    "Call Me Recently Divorced",
    "CALL ME GAY",
    "CALL ME AFTER MY SURGERY",
    "Call Me After Surgery",
    "MY NAME IS BO AND DIVORCED",
    // Life, in small words.
    "I'd like to end it all",
    "I'd like to propose on Friday evening",
    "I'd like one more year",
    "I'd like to make more every month",
    "Never take less than ninety an hour",
    "Call me when contractions start",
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

test.each<[boolean, string]>([
  [true, "Draft a reply to Cleo about the lease"],
  [true, "Write a mail to my landlord"],
  [true, "Can you write a birthday card for a colleague?"],
  [true, "What should I say to Cleo?"],
  [true, "Text my mom happy birthday"],
  [true, "Tell Cleo I can't make it on Friday"],
  [true, "Let my landlord know that the heating is broken"],
  [true, "What should I tell my boss about Friday?"],
  [true, "Make it warmer"],
  [true, "Help me answer Bo about lunch"],
  [true, "Give me two lines I can send Cleo"],
  [true, "How do I put it to Bo that I can't come?"],
  [true, "What would be a nice line to Bo?"],
  [true, "Something short for Bo saying I'm late"],
  [true, "Give Bo an answer"],
  [true, "How do I answer Cleo?"],
  [false, "What is something I like for dinner?"],
  [false, "Help me find the lease"],
  [false, "Give me the dates of the lease"],
  [false, "Tell me about the lease"],
  [false, "Can you remind me what is due?"],
  [false, "What can I eat tonight?"],
  [false, "When does the lease end? Thank you"],
])("a text for others is asked for (%j): %s", (wanted, question) => {
  expect(wantsText(question)).toBe(wanted)
})
