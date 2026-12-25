import { maskText, maskedText } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { matchingPassages } from "../ask/passages"
import { bytes, detailsOf, shorten as shortened } from "./shorten"
import type { Hiding } from "./shorten"

const FILLER = "Blue heron walks beside quiet water. ".repeat(200)
const under = { above: "Note", sent: "Note" }
const hiding = (...hide: Hiding["hide"]): Hiding => ({
  hide,
  terms: {},
  flags: [],
  names: ["Dana Whitlock"],
})
const shorten = (...args: Parameters<typeof shortened>): string =>
  shortened(...args).text
/** Room for as many characters, and as many bytes. */
const room = (most: number) => ({ characters: most, bytes: most })
/** What the reader gets of a text once the gate has hidden in it what it finds there. */
const shown = (text: string, by: Hiding): string =>
  maskedText(maskText(text, { ...by, under: under.sent }))

describe("shorten", () => {
  it("leaves a text that fits as it is", () => {
    expect(
      shorten("Call Dana Whitlock.", room(100), hiding("people"), under)
    ).toBe("Call Dana Whitlock.")
  })

  it("keeps a detail that the gate finds again, so that it gets a stand-in", () => {
    const text = `Dana Whitlock wrote. ${FILLER}`
    expect(shorten(text, room(1_000), hiding("people"), under)).toMatch(
      /^Dana Whitlock wrote\. Blue/
    )
  })

  const before = [
    "account no ",
    "account number: ",
    "acct ",
    "card ending ",
    "booking ref ",
    "policy no. ",
    "case ",
    "@",
    "aunt ",
    "Dr. ",
    "call ",
    "rent is ",
    "PO Box ",
    "",
  ]
  const values = [
    "123 456",
    "12 34 56",
    "0100 555",
    "4471",
    "AB-12",
    "danaw",
    "dwhitlock",
    "Dana",
    "dana.whitlock@yard.example",
    "(555) 010-4477",
    "12 Elm Street, Apt 4",
    "450k",
    "March 3",
  ]
  it.each([
    [["people"]],
    [["numbers"]],
    [["contact", "numbers"]],
    [["amounts", "when"]],
    [["people", "contact", "numbers", "amounts", "when"]],
  ] satisfies [Hiding["hide"][number][]][])(
    "invariant: shows nothing that the whole text would hide, with %j hidden",
    (hide) => {
      const by = hiding(...hide)
      for (const said of before)
        for (const value of values) {
          const text = `The note: ${said}${value} there. ${FILLER}`
          const whole = shown(text, by)
          const short = shown(shorten(text, room(1_000), by, under), by)
          for (const word of value.split(/[^\p{L}\p{N}]+/u))
            if (word !== "" && !whole.includes(word))
              expect(short, `${said}${value}`).not.toContain(word)
        }
    }
  )

  it.each(["My account number", "note account", "acct"])(
    "hides by the whole text what a passage alone no longer tells: %s",
    (said) => {
      const text = `${said}\n\n123 456 is for the survey.\n\n${"Nothing here.\n\n".repeat(200)}`
      const by = hiding("numbers")
      expect(shown(text, by)).not.toMatch(/123|456/)
      const short = shorten(text, room(1_000), by, under, (whole) =>
        matchingPassages(whole, new Set(["survey"]))
      )
      expect(short).toMatch(/is for the survey\./)
      expect(short).not.toMatch(/123|456/)
    }
  )

  it("hides by the whole title what the start of it no longer tells", () => {
    const by = hiding()
    const text = "4829, for the door."
    expect(shorten(text, room(1_000), by, under)).toBe(text)
    expect(
      shorten(text, room(1_000), by, {
        above: "Your sign-in code",
        sent: "Your",
      })
    ).not.toContain("4829")
  })

  it("ends before a detail that does not fit, in characters and in bytes", () => {
    const number = "+1 555 010 4477"
    const by = hiding("contact")
    for (let most = 100; most < 140; most++) {
      const kept = shorten(
        `Caf\u00e9 ${`${number}, `.repeat(50)}`,
        room(most),
        by,
        under
      )
      expect(bytes(kept)).toBeLessThanOrEqual(most)
      expect(kept.replaceAll(number, "")).not.toMatch(/\d/)
    }
  })

  it("keeps all of a text that fits, also where its title had to be cut", () => {
    const text = `The survey is on Monday.\n\n${"Nothing here.\n\n".repeat(200)}`
    expect(
      shorten(
        text,
        room(50_000),
        hiding("numbers"),
        { above: "A long title", sent: "A long" },
        (whole) => matchingPassages(whole, new Set(["survey"]))
      )
    ).toBe(text.trim())
  })

  it("says that nothing is left out where a repeated number is only hidden", () => {
    const by = hiding("numbers")
    const text = "my account 47-1822 is due. Quote 47-1822 when you pay."
    const known = detailsOf([{ text }], by)
    const made = shortened(text, room(1_000), { ...by, known }, under)
    expect(made.text).not.toContain("1822")
    expect(made.all).toBe(true)
    expect(shortened(text, room(30), { ...by, known }, under).all).toBe(false)
  })

  it("counts only characters where no bytes are given", () => {
    const text = "\u6e0b\u8c37\u306e\u8239 ".repeat(40).trim()
    expect(shorten(text, { characters: 200 }, hiding(), under)).toBe(text)
  })

  it.each([
    ["my account 47-1822", "47-1822"],
    ["my account 47-1822", "47 1822"],
    ["my account number: 45 1000", "45 1000"],
    ["booking reference: K7XQ2P", "k7xq2p"],
    ["my policy number 47-1822", "47-1822"],
    ["reference: 47-1822", "47-1822"],
    ["account 47-1822 10 days", "47-1822"],
    ["account 45 1000 10 days", "45 1000"],
  ])("hides what only the left out %j tells: %j", (said, bare) => {
    const by = hiding("numbers")
    const text = `The survey quote ${bare} applies. ${FILLER} ${said} ok.`
    const known = detailsOf([{ text }], by)
    for (const most of [1_000, 50_000]) {
      const kept = shorten(text, room(most), { ...by, known }, under)
      expect(kept).toMatch(/^The survey quote \[hidden\] applies\. Blue/)
      expect(kept).not.toContain(bare)
    }
  })

  it("does not take long over a text made of small passages and details", () => {
    const text = "tax\n\n".repeat(11_800) + "1% ".repeat(20_333)
    const by = hiding("people", "contact", "numbers", "amounts", "when")
    const passages = matchingPassages(text, new Set(["tax"])) ?? []
    expect(passages.length).toBeGreaterThan(10_000)
    const before = performance.now()
    shorten(text, room(16_000), by, under)
    const plain = performance.now() - before
    const at = performance.now()
    shorten(text, room(16_000), by, under, () => passages)
    // It was forty times as long when each passage went over every detail.
    expect(performance.now() - at).toBeLessThan(Math.max(500, 8 * plain))
  })
})
