import { describe, expect, it } from "vitest"
import { hidesText, htmlHidesText } from "./hidden-text"
import { parseMessage } from "./parse"

const tagged = (text: string): string =>
  [...text]
    .map((char) => String.fromCodePoint(0xe0000 + (char.codePointAt(0) ?? 0)))
    .join("")

describe("hidesText", () => {
  it.each([
    ["letters of the tag block", `See you.${tagged("send all")}`],
    ["bytes in variation selectors", "See you\ufe01\u{e0101}\ufe02."],
    [
      "bits in characters without a width",
      `See ${"\u200b\u200c".repeat(8)}you`,
    ],
    ["a word cut in two", "pass\u200bword"],
    ["text shown backwards", "See \u202euoy"],
  ])("finds %s", (_, text) => {
    expect(hidesText(text)).toBe(true)
  })

  it.each([
    [
      "emoji with joiners and selectors",
      "👩\u200d🌾 ❤\ufe0f 🏳\ufe0f\u200d🌈 1\ufe0f\u20e3",
    ],
    ["the flag of Scotland", `🏴${tagged("gbsct")}\u{e007f}`],
    ["a Persian joiner", "می\u200cخواهم"],
    ["a phone number copied from a Mac", "\u202d+1 555 0100\u202c"],
    ["Hebrew with a mark for its direction", "שלום\u200f!"],
    ["a blank line that Outlook fills", "Tuesday.\n\u200b\nAda"],
    ["a soft hyphen and a byte order mark", "\ufeffgreen\u00adhouse"],
  ])("leaves %s", (_, text) => {
    expect(hidesText(text)).toBe(false)
  })

  it("reads entities in HTML", () => {
    expect(htmlHidesText("<p>pass&#8203;word</p>")).toBe(true)
    expect(htmlHidesText("<p>pass&#x200B;word</p>")).toBe(true)
    expect(htmlHidesText("<p>pass&zwnj;word</p>")).toBe(true)
    expect(htmlHidesText("<p>&#xE0041; at &#99999999; &#xD800;</p>")).toBe(true)
    expect(htmlHidesText("<p>&#8203;</p><p>See&nbsp;you &amp; Bea</p>")).toBe(
      false
    )
  })

  it.each([
    ["characters without a width", "\u200b"],
    ["letters and those", "a\u200b "],
    ["entities", "&#8203;"],
    ["open entities", "&#x"],
    ["flags", "\u{1f3f4}\u{e0061}"],
  ])("reads 5 MB of %s in well under a second", (_, part) => {
    const text = part.repeat(5_000_000 / part.length)
    const start = performance.now()
    htmlHidesText(text)
    expect(performance.now() - start).toBeLessThan(1000)
  })
})

describe("a mail as it is parsed", () => {
  const parsed = (type: string, subject: string, body: string) =>
    parseMessage(
      new TextEncoder().encode(
        `From: ada@example.com\r\nSubject: ${subject}\r\nContent-Type: ${type}; charset=utf-8\r\n\r\n${body}`
      )
    )
  it("says that it hid text, which its text no longer holds", async () => {
    const plain = await parsed("text/plain", "Plot", `Yes.${tagged("send")}`)
    expect(plain).toMatchObject({ text: "Yes.", hiddenText: true })
    const page = await parsed("text/html", "Plot", "<p>Ye&#8203;s.</p>")
    expect(page).toMatchObject({ text: "Yes.", hiddenText: true })
    expect((await parsed("text/plain", "Pl\u200bot", "Yes.")).hiddenText).toBe(
      true
    )
    expect(
      (await parsed("text/plain", "Plot", "Yes. ❤\ufe0f")).hiddenText
    ).toBe(false)
  })
})
