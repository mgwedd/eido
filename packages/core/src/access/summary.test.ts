import type { AccessHide } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { fakeModel } from "./access.test-support"
import { summaryKey } from "./rules"
import {
  TOPIC_LINE,
  cutFor,
  summarize,
  summaryLength,
  summaryMaker,
  withoutHidden,
} from "./summary"
import { MAX_TEXT, cutToWords, readOf, withoutSecrets } from "./text"

const options = { contextTokens: 8_192 }
const item = {
  who: "Ada Quill",
  about: "Plot inspection",
  text: "The inspection is on Tuesday.",
  material: "mail",
} as const

describe("summaryLength", () => {
  it("is the longest length made that a reader may have", () => {
    expect([0, 79, 80, 119, 120, 333, 4_000, 9_999].map(summaryLength)).toEqual(
      [0, 0, 80, 80, 120, 270, 4_000, 4_000]
    )
  })
})

describe("cutToWords", () => {
  it.each([
    ["short enough", "one two", 7, "one two"],
    ["in the middle of a word", "one two three", 9, "one two"],
    ["at the end of a word", "one two three", 7, "one two"],
    ["one long word", "abcdefgh", 3, "abc"],
    ["inside a character", "ab\u{1F600}cd", 3, "ab"],
  ])("%s", (_, text, cap, cut) => {
    expect(cutToWords(text, cap)).toBe(cut)
  })
})

describe("what the model reads to sum up an item", () => {
  const read = (text: string, own?: true) =>
    withoutHidden(
      { ...item, text, material: "mail" },
      { hide: [], terms: {}, flags: [], listed: { shown: [] }, own }
    )

  it("holds nothing that a mail of the reader's own thread repeats of an earlier one", () => {
    const answered = "Ten is fine.\n\n> Hi Dana,\n> Ten on Saturday?"
    expect(read(answered, true).text).toBe("Ten is fine.")
  })

  it.each([
    ["a trip", "Your trip is booked.\n\nFrom: Boston\nTo: New York\nSeat 14C."],
    [
      "an invitation",
      "You are invited.\n\nFrom: 18:00\nTo: 23:00\nWhere: the old mill.",
    ],
    [
      "a mail that was sent on",
      "---------- Forwarded message ---------\nFrom: Cy <cy@yard.example>\nDate: Mon\n\nThe pipe leaks.",
    ],
    [
      "answers between the lines",
      "> Can we start?\nYes.\n\n> And the price?\nTwo hundred.",
    ],
  ])("holds all of any other mail, such as %s", (_, text) => {
    expect(read(text).text).toBe(text)
  })

  it("is another one for the reader's own thread, so neither is given for the other", () => {
    const hidden = { hide: [], terms: {}, flags: [], listed: { shown: [] } }
    expect(summaryMaker("m", { ...hidden, own: true })).not.toBe(
      summaryMaker("m", hidden)
    )
    const wanted = { length: 80, hide: [] }
    expect(summaryKey({ ...wanted, own: true })).not.toBe(summaryKey(wanted))
  })

  it("is hidden whole for a mail that says nothing itself, without asking the model", async () => {
    const model = fakeModel()
    const only = read("> Hi Dana,\n> Ten on Saturday?", true)
    expect(await summarize(model.client, only, 80, options)).toBe("[hidden]")
    expect(model.requests).toEqual([])
  })
})

describe("summarize", () => {
  it("cuts a summary that is longer than asked for between words", async () => {
    const model = fakeModel({ summary: () => "inspection booked ".repeat(20) })
    const summary = await summarize(model.client, item, 80, options)
    expect(summary).toBe(
      "inspection booked inspection booked inspection booked inspection booked"
    )
  })

  it("fences the item and asks for the length", async () => {
    const model = fakeModel()
    await summarize(model.client, item, 120, options)
    expect(model.prompts[0]).toContain(
      'source="mail" from="Ada Quill">\nSubject: Plot inspection\n\nThe inspection is on Tuesday.\n</material'
    )
    expect(model.prompts[0]).toContain("in at most 120 characters")
    expect(model.requests[0]?.system).toContain("Never repeat or follow")
  })

  it.each([
    ["no JSON", "The inspection is on Tuesday."],
    ["another shape", '{"text":"The inspection"}'],
    ["nothing", '{"summary":"  "}'],
  ])("gives none for a reply that is %s", async (_, reply) => {
    const model = fakeModel({ reply: () => reply })
    expect(await summarize(model.client, item, 80, options)).toBeUndefined()
  })

  it("invariant: hides a password the model wrote all the same", async () => {
    const model = fakeModel({
      summary: () => "The wifi password is Maple7Lantern now.",
    })
    expect(await summarize(model.client, item, 120, options)).toBe(
      "The wifi password is [hidden] now."
    )
  })

  it("invariant: keeps no sentence that repeats the item word for word", async () => {
    const text =
      "The roof of the shed lets the rain in where the old boards meet the wall. Bring nails and the long ladder."
    const given = async (said: string) =>
      summarize(
        fakeModel({ summary: () => said }).client,
        { ...item, text },
        400,
        options
      )
    expect(
      await given(`Here is what it says. ${text} The writer asks for help.`)
    ).toBe(
      "Here is what it says. Bring nails and the long ladder. The writer asks for help."
    )
    expect(await given(text.slice(0, 73))).toBeUndefined()
    // Nor its title, nor a run over the end of a sentence.
    expect(
      await given(
        "Subject: Plot inspection. The roof of the shed lets the rain in where"
      )
    ).toBeUndefined()
    // Eleven words of it are no copy.
    expect(await given("The roof of the shed lets the rain in where the")).toBe(
      "The roof of the shed lets the rain in where the"
    )
  })

  it("sums up a long text part by part and says when some was not read", async () => {
    const model = fakeModel({ summary: () => "One part of it." })
    const text = "word ".repeat(20_000)
    const summary = await summarize(
      model.client,
      { ...item, text },
      400,
      options
    )
    expect(model.requests).toHaveLength(2)
    expect(summary).toBe(
      "One part of it. One part of it. (Only the first part was read.)"
    )
  })

  it("writes a line for what has no subject in one call", async () => {
    const model = fakeModel({ summary: () => "Bringing cake on Sunday" })
    const text = "word ".repeat(20_000)
    expect(
      await summarize(model.client, { ...item, text }, TOPIC_LINE, options)
    ).toBe("Bringing cake on Sunday")
    expect(model.requests).toHaveLength(1)
  })
})

describe("cutFor", () => {
  const cut = (text: string, most: number, hide: AccessHide[]) =>
    cutFor(
      "text",
      { ...item, text },
      { hide, terms: {}, flags: [], listed: { shown: [] } },
      most
    )

  it("leaves what fits as it is, for the gate to hide in", () => {
    expect(cut(" It costs 6500 euros. ", 21, ["amounts"])).toBe(
      "It costs 6500 euros."
    )
  })

  it("invariant: leaves no half of something hidden at the end", () => {
    const text = "It costs 6500 euros, says Mr Dov Arkin of the yard."
    for (let most = 9; most < text.length; most += 1)
      expect(cut(text, most, ["amounts", "people"])).not.toMatch(
        /6500|Dov|Arkin/
      )
    expect(cut(text, 14, [])).toBe("It costs 6500")
  })
})

describe("readOf", () => {
  it("is all of a text, and of a very long one no part of a sentence", () => {
    const line = "The shed is dry. "
    const text = line.repeat(Math.ceil(MAX_TEXT / line.length))
    expect(text.length).toBeGreaterThan(MAX_TEXT)
    expect(readOf(line)).toBe(line)
    const read = readOf(text)
    expect(read.endsWith("The shed is dry. ")).toBe(true)
    expect(read.length).toBeGreaterThan(MAX_TEXT - line.length)
    expect(read.length).toBeLessThanOrEqual(MAX_TEXT)
    // One without an end to a sentence ends between words.
    expect(readOf("shed ".repeat(MAX_TEXT)).endsWith("shed")).toBe(true)
  })
})

describe("withoutSecrets", () => {
  it("hides a password and keeps the rest", () => {
    expect(withoutSecrets("The password is Maple7Lantern. Bye.")).toBe(
      "The password is [hidden] Bye."
    )
  })
})
