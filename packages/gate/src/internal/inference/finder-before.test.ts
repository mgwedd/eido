import { describe, expect, it } from "vitest"
import {
  readShippedSensitivity,
  SENSITIVITY_DEFAULT_PATH,
} from "../sensitivity"
import { LABEL, maskTexts } from "./finder.test-support"
import type { HideOptions } from "./finder.test-support"
import { maskTextsBefore } from "./finder-before.test-support"
import { maskTextsMain } from "./finder-main.test-support"

// Synthetic people, addresses and numbers only.
const ROUNDS = 4_000
const NAMES = ["Dana Reyes", "José Ñíguez", "Mary-Ann Lee", "The Bank of May"]
const PATTERNS = {
  ...readShippedSensitivity(SENSITIVITY_DEFAULT_PATH).patterns,
  email: "[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}",
  plate: "[a-z]{2}-\\d{3}",
}

const PARTS = [
  "dana.reyes@example.com",
  "root@localhost",
  "https://example.org/p?t=ab12",
  "www.example.net",
  "+44 20 7946 0958",
  "(202) 555-0199",
  "202 555 0199",
  "0161 496 0999",
  "4111 1111 1111 1234",
  "GB00EXMP12345678901234",
  "48213377",
  "12345",
  "9876543210123",
  "QX7R2P9",
  "AB-12-CD",
  "12 Oak Street",
  "42 North Main Ave.",
  "ab-123",
  "Dana",
  "Reyes",
  "DANA REYES",
  "dana",
  "José Ñíguez",
  "Mary-Ann",
  "May",
  "Lee",
  "Sort code",
  "your password:",
  "the",
  "x",
  "A",
  "7",
  "19",
  "$",
  "é",
  "①",
  "½",
  "ﬁ",
  "４２",
  "e\u0301",
  "\u200b",
  "\u00ad",
  "\u00a0",
  "\u2011",
  "가",
  "ᄒ",
  "ㅏ",
  "ｶﾞ",
  "@",
  "+",
  "-",
  "_",
  "/",
  ".",
  ",",
  ":",
  "(",
  ")",
  "<",
  "'",
  "\n",
]

const FIGURES = [
  "$1,234.56",
  "€1.234,56",
  "1 234 €",
  "US$75",
  "$5k",
  "£2.5M",
  "€3 million",
  "EUR 45",
  "12500 CHF",
  "CHF 1'250.50",
  "Rs. 500",
  "250 kr",
  "€123456789",
  "$20-30",
  "7,654.32",
  "20 dollars",
  "2027-08-02",
  "2027-08-02T09:15:00Z",
  "02/08/2027",
  "2/8/27",
  "02.08.27",
  "02-08-27",
  "2 August 2027",
  "2nd of August",
  "12-Aug-2027",
  "2-5 August",
  "Aug. 2nd, 2027",
  "August 2027",
  "5 May",
  "Wednesday",
  "Sat 2",
  "14:30",
  "9:05 pm",
  "10-11am",
  "14h30",
  "¥",
  "kr",
  "USD",
  "'27",
  "th",
  "to",
]

/** A small fixed-seed generator, so a failure can be run again. */
function numbers(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9
    return ((state ^ (state >>> 13)) >>> 0) % below
  }
}

/** For each character of the text, whether the reader of the masked text gets it. */
function readable(text: string, masked: ReturnType<typeof maskTexts>) {
  const shown = new Array<boolean>(text.length).fill(true)
  const [out = ""] = masked.texts
  let at = 0
  let read = 0
  for (const { 0: label, index } of out.matchAll(LABEL)) {
    at += index - read
    const value = masked.restore(label)
    expect(text.slice(at, at + value.length)).toBe(value)
    shown.fill(false, at, at + value.length)
    at += value.length
    read = index + label.length
  }
  expect(at + out.length - read).toBe(text.length)
  return shown
}

/** What the reader of the masked text gets now and did not get before, in random texts. */
function compare(
  parts: readonly string[],
  before: (text: string) => ReturnType<typeof maskTexts>,
  hide: HideOptions
) {
  const next = numbers(20_261_224)
  let hidden = 0
  for (let round = 0; round < ROUNDS; round += 1) {
    const text = Array.from(
      { length: 1 + next(9) },
      () => (parts[next(parts.length)] ?? "") + (next(2) === 0 ? " " : "")
    ).join("")
    const then = readable(text, before(text))
    const now = readable(text, maskTexts([text], NAMES, PATTERNS, { hide }))
    hidden += then.filter((shown) => !shown).length
    // A space or an invisible character beside a label tells nothing.
    const uncovered = text
      .split("")
      .filter(
        (char, at) => !then[at] && now[at] && !/[\s\u200b\u00ad]/.test(char)
      )
    expect(uncovered, JSON.stringify(text)).toEqual([])
  }
  expect(hidden).toBeGreaterThan(ROUNDS)
}

describe("the finder in place of the old patterns", () => {
  it("invariant: masking never leaves readable what it hid before", () => {
    compare(PARTS, (text) => maskTextsBefore([text], NAMES, PATTERNS), {})
  }, 60_000)

  it.each<HideOptions>([
    {},
    { amounts: true },
    { dates: true },
    { amounts: true, dates: true },
  ])(
    "invariant: nor what the masking of #1489 hid, asked to hide %j",
    (hide) => {
      const before = (text: string) =>
        maskTextsMain([text], NAMES, PATTERNS, { hide })
      compare(PARTS, before, hide)
      compare([...FIGURES, ...PARTS], before, hide)
      compare(FIGURES, before, hide)
    },
    60_000
  )
})
