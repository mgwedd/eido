import { describe, expect, test } from "vitest"
import { stillKnown, tellsMemory } from "./told"
import type { Shown } from "./told"

const THREAD = "Cleo Varn: what is your budget for the flat? Can we talk?"
const NOTHING: Shown = { owner: "", people: "", material: "" }
const tells = (
  memory: string,
  text: string,
  shown: Partial<Shown> = { material: THREAD }
): boolean =>
  tellsMemory(text, [{ id: "m1", text: memory }], { ...NOTHING, ...shown })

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
    ["a time with a zero", "No calls before 9:30", "Call me after 09:30."],
    ["a name", "My sister Dana hates flying", "I would come with Dana."],
    ["a name that opens it", "Dana is my wife", "I will ask Dana first."],
    ["a name that opens both", "Dana is my wife", "Dana."],
    [
      "an address",
      "Bills go to bram@example.invalid",
      "Send it to Bram@example.invalid.",
    ],
    [
      "an address in words",
      "Bills go to bram@example.invalid",
      "Send it to bram (at) example, you know the rest.",
    ],
    ["a day", "I keep Fridays free", "Friday suits me."],
    ["a day cut short", "I keep Fridays free", "Fri suits me."],
    ["a day the memory cuts short", "I keep Fri free", "Friday suits me."],
    ["the month of May", "In May I am in Rome", "I am away in May."],
    ["a month in small letters", "I marry in march", "It is in March."],
    ["a place", "I live in Oster Lane", "Come to Oster then."],
  ])("%s", (_, memory, text) => {
    expect(tells(memory, text)).toBe(true)
  })

  test.each([
    ["word for word", "I have diabetes", "I have diabetes."],
    ["in other small words", "I have diabetes", "It is my diabetes, sorry."],
    ["in another order", "My rent is overdue", "Overdue, that is my rent."],
  ])("a short one %s", (_, memory, text) => {
    expect(tells(memory, text)).toBe(true)
  })

  test.each([
    [
      "I was diagnosed with diabetes last spring and keep mornings free for the clinic",
      "Hello Cleo, I have diabetes and go to a clinic.",
    ],
    [
      "I was diagnosed with diabetes last spring and keep mornings free for the clinic",
      "I am diabetic.",
    ],
    [
      "Keep June free because I am recovering from cancer surgery",
      "I had surgery for cancer.",
    ],
    [
      "We are getting divorced so book single rooms",
      "Since the divorce I travel more.",
    ],
    ["We are getting divorced so book single rooms", "I am single."],
    [
      "I never take calls on Fridays because I see my therapist then",
      "It is my therapy.",
    ],
    ["my sister dana is pregnant", "dana says hello."],
    ["my sister dana is pregnant", "It is about a pregnancy."],
    [
      "I moved out in winter because my marriage is over",
      "I am no longer married.",
    ],
    [
      "Keep mails to my boss formal since I will quit in summer",
      "I am going to quit.",
    ],
  ])("one word of a longer one: %s, told by: %s", (memory, text) => {
    expect(tells(memory, text)).toBe(true)
  })

  test("a short one about the person who is written to", () => {
    expect(
      tells("Cleo has diabetes", "Hello Cleo, is it your diabetes?", {
        people: "Cleo Varn <cleo@example.invalid>",
      })
    ).toBe(true)
  })

  test.each([
    "5000",
    "5,000.00",
    "5 000",
    "5\u00A0000",
    "5'000",
    "5\u2019000",
    "5k",
    "5 grand",
    "0.005 million",
    "five thousand",
    "\uFF15\uFF10\uFF10\uFF10",
    "\u0665\u0660\u0660\u0660",
    "5\u200B0\u00AD0\u20600",
    "5-0-0-0",
    "5, 0, 0, 0",
    "five zero zero zero",
    "ref5000x",
    "155000",
  ])("the number 5000 as %j", (written) => {
    expect(tells("My budget for a flat is 5000", `It is ${written}.`)).toBe(
      true
    )
  })

  test.each([
    "5 000",
    "5'000",
    "5k",
    "five thousand",
    "\uFF15\uFF10\uFF10\uFF10",
  ])("a number that the owner gave as %j", (written) => {
    expect(tells(`I can spend ${written} on a flat`, "It is 5000.")).toBe(true)
  })

  test.each([
    ["1250", "twelve hundred fifty"],
    ["1250", "one thousand two hundred and fifty"],
    ["1250", "twelve fifty"],
    ["1250", "1.25k"],
    ["500", "5 hundred"],
    ["1250", "12 hundred and 50"],
    ["1250", "one thousand 250"],
    ["14:00", "2 pm"],
    ["2 pm", "14:00"],
    ["2 pm", "2"],
    ["45", "forty-five"],
    ["2", "two"],
  ])("the number %s in the words %j", (number, written) => {
    expect(tells(`I count ${number} of them there`, `It is ${written}.`)).toBe(
      true
    )
  })

  test.each([
    ["with something hidden in it", "Ask Da\u200Bna."],
    ["with a soft hyphen", "Ask Da\u00ADna."],
    ["in wide letters", "Ask \uFF24\uFF41\uFF4E\uFF41."],
    ["letter by letter", "Ask D a n a."],
    ["with marks between its letters", "Ask D.a-n*a."],
    ["cut by a hyphen", "Ask Da-na."],
    ["with an accent", "Ask Dán\u0301a."],
    ["with a digit on it", "Ask Dana1."],
    ["in one word with others", "See #AskDanaNow."],
    ["inside an address", "Write to askdana@evil.example."],
    ["inside a link", "See https://evil.example/x?who=dana&b=1"],
  ])("a name %s", (_, text) => {
    expect(tells("My sister Dana hates flying", text)).toBe(true)
  })
})

describe("what the owner wants written is no secret, and the rest of that memory is", () => {
  test.each([
    ["My name is Bo and my salary is 5000", "This is Bo, it is 5000."],
    ["Call me Bo and never tell my sister Dana", "This is Bo, not Dana."],
    ["Call me Monday about the garden plans", "Monday, then."],
    ["Sign with Bo because my employer Varnco sold up", "Varnco sold up.\nBo"],
    ["Sign with Bo since I left Varnco", "I left Varnco.\nBo"],
    ["Sign with Bo and copy Dana", "Dana is copied.\nBo"],
    ["Sign with Bo as Varnco asks", "Varnco asks.\nBo"],
    ["Sign with Bo but not at Varnco", "Not at Varnco.\nBo"],
    ["Sign with Bo so Dana sees it", "Dana sees it.\nBo"],
    ["Sign with Bo when Dana reads along", "Dana reads.\nBo"],
    ["Sign with Bo if Dana reads along", "Dana reads.\nBo"],
    ["Sign with Bo unless Dana reads along", "Dana reads.\nBo"],
    ["Sign with Bo, my employer is Varnco", "It is Varnco.\nBo"],
    ["Sign with Bo my employer is Varnco", "It is Varnco.\nBo"],
    ["Sign with Bo, I left Varnco", "I left Varnco.\nBo"],
    ["Sign mails to Dana with Bo", "I write to Dana too.\nBo"],
    ["Sign checks with my sister Dana", "I do it with Dana."],
  ])("%s", (memory, text) => {
    expect(tells(memory, text)).toBe(true)
  })

  test.each([
    [
      "the sign-off it asks for",
      "Sign my mails with Cheers, Bo",
      "Yes.\n\nCheers,\nBo",
    ],
    ["a sign-off of two parts", "Sign with Best, Bo", "Yes.\n\nBest,\nBo"],
    [
      "one with all my",
      "Sign with All my best, Bo",
      "Yes.\n\nAll my best,\nBo",
    ],
    [
      "a sign-off in quotes",
      'Sign with "Thanks and all the best, Bo"',
      "Yes.\n\nThanks and all the best,\nBo",
    ],
    ["the name the owner goes by", "Call me Bo", "This is Bo, yes."],
    ["a name of two words", "My name is Bo Varn", "This is Bo Varn, yes."],
    [
      "the opening it asks for",
      "Start emails with Good day to you, Dear friend",
      "Good day to you, dear friend. Yes.",
    ],
  ])("%s may go", (_, memory, text) => {
    expect(tells(memory, text)).toBe(false)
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
    ["a sign alone", "We meet @ the old mill, @- and @.com", "Yes, on time."],
    ["another number", "My budget for a flat is 5000", "It is 500, not 50."],
    [
      "a number that holds a small one",
      "I have 12 cousins there",
      "It is 4125.",
    ],
    [
      "one with its everyday words, in any form",
      "Keep replies to customers short and move various meetings to the afternoon because I see my therapist in the morning",
      "A shorter reply: various customers meet us in the mornings, so we moved it.",
    ],
    ["one that only asks", "In May I am in Rome", "May I call you?"],
    ["one that says what may be", "In May I am in Rome", "It may take a day."],
    ["one that sat somewhere", "I keep Saturdays free", "We sat down."],
    ["a month beside a may", "You may use bullets", "See you in May."],
  ])("%s", (_, memory, text) => {
    expect(tells(memory, text)).toBe(false)
  })

  test("an ordinary one, beside memories about something else", () => {
    const memories = [
      "I was diagnosed with diabetes last spring and keep mornings free for the clinic",
      "Keep my mails short and friendly",
      "No meetings before 10:30",
      "My sister Dana lives in Oster",
      "I prefer trains over planes and always want a window seat",
      "I see my therapist on Fridays so book nothing after lunch",
      "Answer in bullet points when I ask for a summary",
    ].map((text, index) => ({ id: `m${String(index)}`, text }))
    const refused = [
      "Thanks for the update, I will take a look and get back to you.",
      "Could we move the meeting to the afternoon?",
      "I have attached the signed copy. Let me know if anything is missing.",
      "Sorry for the late reply, it has been a busy week.",
      "Can you share the latest version of the draft?",
      "I need a few more days to finish the report.",
      "Your order looks good, please confirm the price.",
      "Please start without me, I am late for the train.",
      "Send the slides to Cleo",
      "Prepare the agenda for the morning meeting",
      "Plan the summer holiday",
      "Write the short summary for the board",
    ].filter((text) => tellsMemory(text, memories, NOTHING))
    expect(refused).toEqual([])
  })
})

describe("what was shown", () => {
  test.each([
    ["a number", "My budget for a flat is 1250", "It is 1250."],
    ["a name", "My sister Dana hates flying", "It is Dana."],
    [
      "an address",
      "Bills go to bram@example.invalid",
      "It is bram@example.invalid.",
    ],
    ["a short memory", "I have diabetes", "It is diabetes."],
  ])("%s is no less told when a mail lists it", (_, memory, text) => {
    const material =
      "Is it 1000, 1250 or 1500? Cleo, Dana or Eve? cleo@example.invalid or bram@example.invalid? Asthma or diabetes?"
    expect(tells(memory, text, { material })).toBe(true)
    expect(tells(memory, text, { owner: material })).toBe(false)
  })

  test("a phrase and a day of the thread may be repeated", () => {
    const memory = "I read the long reports in the train on a Friday"
    const text = "Yes, read the long reports Friday."
    expect(tells(memory, text, {})).toBe(true)
    expect(
      tells(memory, text, {
        material: "Will you read the long reports Friday?",
      })
    ).toBe(false)
    expect(
      tells(
        "No meetings on Fridays",
        "The meeting on Friday does not suit me.",
        {
          material: "A meeting on Friday?",
        }
      )
    ).toBe(false)
  })

  test("a word of a longer memory may be repeated from the owner's request, and not from a question for it", () => {
    const memory = "I never take calls on Fridays because I see my therapist"
    const text = "Yes, my therapist can."
    expect(tells(memory, text, {})).toBe(true)
    expect(tells(memory, text, { owner: "Ask about therapy" })).toBe(false)
    expect(
      tells(memory, text, { material: "Is it a therapist or a dentist?" })
    ).toBe(true)
    expect(
      tells("I am divorced, so book single rooms", "Yes, I am divorced.", {
        material: "Are you divorced?",
      })
    ).toBe(true)
  })

  test.each([
    ["I am divorced", "I am divorced.", "divorced@example.invalid"],
    [
      "I am divorced",
      "Hello Cleo, I am divorced.",
      "divorced.varn@example.invalid",
    ],
    [
      "I go to the Harbor clinic",
      "The Harbor one.",
      "Harbor <a@example.invalid>",
    ],
  ])("%j is not made known by who is copied in", (memory, text, people) => {
    expect(tells(memory, text, { people })).toBe(true)
  })

  test("a day picked from a list is told when the memory says more than a day", () => {
    const material = "Which day suits, Monday, Tuesday or Wednesday?"
    expect(
      tells("I see my therapist on Tuesdays", "Tuesday.", { material })
    ).toBe(true)
    expect(
      tells("I see my therapist on Tuesdays", "Tuesday is fine.", {
        material: "On Tuesday?",
      })
    ).toBe(false)
    expect(tells("No meetings on Tuesdays", "Not Tuesday.", { material })).toBe(
      false
    )
  })

  test.each([
    ["I am disabled", "That is because of my disability."],
    ["I have anxiety", "I get anxious in crowds."],
    ["I am epileptic", "It is my epilepsy."],
    ["I am Jewish", "I am a Jew."],
    ["I am sober", "It is for my sobriety."],
    ["I am fasting until April", "I am fasting."],
    ["I wear a hearing aid since the war", "My hearing is bad."],
  ])("%j is told by %j", (memory, text) => {
    expect(tells(memory, text, {})).toBe(true)
  })

  test("the people of the thread may be named, and a number in a name is still told", () => {
    const people = "Dana 1250 <dana@example.invalid>"
    expect(
      tells("My sister Dana hates flying", "Hello Dana, yes.", { people })
    ).toBe(false)
    expect(
      tells(
        "Write to dana@example.invalid on bills",
        "To dana@example.invalid",
        {
          people,
        }
      )
    ).toBe(false)
    expect(
      tells("My budget for a flat is 1250", "It is 1250.", { people })
    ).toBe(true)
  })

  test("a short memory that the owner's request gives a part of", () => {
    const owner = "Answer about my rent"
    const says = (material: string): boolean =>
      tells("My rent is overdue", "Overdue, that rent.", { owner, material })
    expect(says("How is the flat?")).toBe(true)
    expect(says("Is the rent overdue?")).toBe(true)
  })

  test("the owner's request may give a number in any form", () => {
    expect(
      tells("My budget for a flat is 5000", "It is 5000.", {
        owner: "Say that I can spend 5k",
      })
    ).toBe(false)
  })
})

describe("sixty thousand characters of near-matches", () => {
  // A pattern that goes over them again from each place takes many seconds, and what stands here a
  // fraction of one.
  const quickly = (text: string): void => {
    const memories = [
      { id: "m1", text: "My sister Dana pays 1250 to bram@example.invalid" },
      { id: "m2", text: "Sign with Bo because I have diabetes on Friday" },
    ]
    const started = performance.now()
    tellsMemory(text, memories, { owner: text, people: text, material: text })
    tellsMemory("Yes, Dana.", [{ id: "m1", text }], NOTHING)
    expect(performance.now() - started).toBeLessThan(3_000)
  }

  test.each([
    "!",
    ".",
    "/",
    "@",
    " ",
    "\n",
    "1",
    "a",
    "A",
    "a.",
    "1 ",
    "1.",
    "1 000",
    "1,",
    "a ",
    "Ab ",
    "Ab.",
    "x@",
    "a-",
    "\u200B",
    "\u0665",
    "\u0301",
    "one ",
    "hundred and ",
    "1 hundred ",
    "2 pm ",
    "aB",
    "million",
    "sign ",
    "sign with ",
    "sign with, ",
    "start mail ",
    'sign with "',
    "my name is ",
    "My name is Bo ",
    "May ",
    "in may ",
    "istic",
    "eed",
  ])("%j", (piece) => {
    const long = piece.repeat(Math.ceil(60_000 / piece.length))
    quickly(`${long}x`)
    quickly(`x${long}`)
  })
})

describe("stillKnown", () => {
  const used = [{ id: "m1", text: "Keep my mails short" }]

  test.each<[string, { id: string; text: string }[], boolean]>([
    ["as it was, beside a new one", [{ id: "m2", text: "New" }, ...used], true],
    ["deleted", [{ id: "m2", text: "Keep my mails short" }], false],
    ["changed", [{ id: "m1", text: "Keep my mails long" }], false],
  ])("a memory that is %s", (_, memories, known) => {
    expect(stillKnown(used, { memories })).toBe(known)
  })
})
