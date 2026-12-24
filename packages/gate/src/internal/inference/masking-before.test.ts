import { describe, expect, it } from "vitest"
import {
  readShippedSensitivity,
  SENSITIVITY_DEFAULT_PATH,
} from "../sensitivity"
import { maskTexts } from "./masking"
import { maskTextsBefore } from "./masking-before.test-support"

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

/** A small fixed-seed generator, so a failure can be run again. */
function numbers(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9
    return ((state ^ (state >>> 13)) >>> 0) % below
  }
}

const LABEL = /(?:LINK|EMAIL|PHONE|NUMBER|CODE|ADDRESS|PERSON|OTHER)_[A-Z]{6}/g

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

describe("the finder in place of the old patterns", () => {
  it("invariant: masking never leaves readable what it hid before", () => {
    const next = numbers(20_261_224)
    let hidden = 0
    for (let round = 0; round < ROUNDS; round += 1) {
      const text = Array.from(
        { length: 1 + next(9) },
        () => (PARTS[next(PARTS.length)] ?? "") + (next(2) === 0 ? " " : "")
      ).join("")
      const before = readable(text, maskTextsBefore([text], NAMES, PATTERNS))
      const now = readable(text, maskTexts([text], NAMES, PATTERNS))
      hidden += before.filter((shown) => !shown).length
      // A space or an invisible character beside a label tells nothing.
      const uncovered = text
        .split("")
        .filter(
          (char, at) => !before[at] && now[at] && !/[\s\u200b\u00ad]/.test(char)
        )
      expect(uncovered, JSON.stringify(text)).toEqual([])
    }
    expect(hidden).toBeGreaterThan(ROUNDS)
  }, 60_000)
})
