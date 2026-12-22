import { describe, expect, it } from "vitest"
import {
  readShippedSensitivity,
  SENSITIVITY_DEFAULT_PATH,
} from "../sensitivity"
import { maskTexts, restoreJson } from "./masking"

// Synthetic people and addresses only: example domains and 555 numbers.

const PATTERNS = readShippedSensitivity(SENSITIVITY_DEFAULT_PATH).patterns

const mask = (text: string, names: string[] = []) =>
  maskTexts([text], names, PATTERNS)
const only = (text: string, names: string[] = []) =>
  mask(text, names).texts[0] ?? ""

describe("maskTexts", () => {
  it.each([
    [
      "an address",
      "write to dana.reyes@example.com today",
      "dana.reyes",
      "EMAIL",
    ],
    ["a link", "see https://example.com/p?token=abc123 now", "token", "LINK"],
    ["a bare link", "see www.example.org/dana now", "example.org", "LINK"],
    ["a US phone", "call (555) 010-4477 now", "4477", "PHONE"],
    ["an international phone", "call +44 20 7946 0958 now", "0958", "PHONE"],
    ["a street address", "at 42 North Main Street by noon", "Main", "ADDRESS"],
    ["a booking code", "ref QX7R2P9 please", "QX7R2P9", "CODE"],
    ["a long number", "order 48213377 shipped", "48213377", "NUMBER"],
  ])("replaces %s", (_, text, secret, kind) => {
    const { texts, restore } = mask(text)
    expect(texts[0]).not.toContain(secret)
    expect(texts[0]).toMatch(new RegExp(`${kind}_[A-Z]{6}`))
    expect(restore(texts[0] ?? "")).toBe(text)
  })

  it("replaces a name in full, in part and in capitals, and leaves the common word", () => {
    const text =
      "Will Reyes wrote. Will said REYES will pay. reyes, will and Willow stay."
    const masked = only(text, ["will reyes"])
    expect(masked).not.toMatch(/Will Reyes|\bWill\b|REYES/)
    expect(masked).toContain("will pay")
    expect(masked).toContain("Willow stay")
    expect(mask(text, ["will reyes"]).restore(text)).toBe(text)
  })

  it("does not mask the small words of an organisation's name", () => {
    const masked = only("The parcel is at the depot. Bank of Example wrote.", [
      "The Bank of Example",
    ])
    expect(masked).toMatch(/^The parcel is at the depot\. /)
    expect(masked).not.toContain("Example")
  })

  it("masks names in scripts with accents and outside Latin", () => {
    const masked = only("José Ñíguez and Мария met.", ["José Ñíguez", "Мария"])
    expect(masked).not.toMatch(/José|Ñíguez|Мария/)
  })

  it("gives one value one label across every text, and different values different ones", () => {
    const { texts } = maskTexts(
      ["a@example.com b@example.com", "a@example.com"],
      [],
      PATTERNS
    )
    const [first = "", second = ""] = (texts[0] ?? "").split(" ")
    expect(first).not.toBe(second)
    expect(texts[1]).toBe(first)
  })

  it("draws new labels for each request, so two requests cannot be linked", () => {
    const labels = new Set(
      Array.from({ length: 20 }, () => only("a@example.com"))
    )
    expect(labels.size).toBeGreaterThan(1)
  })

  it("never uses a label the mail already holds", () => {
    // The first six draws spell AAAAAA, which the text holds; the next six spell BBBBBB.
    let draws = 0
    const text = "EMAIL_AAAAAA wrote from a@example.com"
    const { texts, restore } = maskTexts([text], [], {}, () =>
      draws++ < 6 ? 0 : 1
    )
    expect(texts[0]).toBe("EMAIL_AAAAAA wrote from EMAIL_BBBBBB")
    expect(restore(texts[0] ?? "")).toBe(text)
  })

  it("does not mask a label again when a person has a label's word as a name", () => {
    const text = "Email Person at a@example.com"
    const { texts, restore } = mask(text, ["Email Person"])
    expect(texts[0]).toMatch(/^PERSON_[A-Z]{6} at EMAIL_[A-Z]{6}$/)
    expect(restore(texts[0] ?? "")).toBe(text)
  })

  it("leaves a label it did not make as it is", () => {
    expect(mask("a@example.com").restore("PERSON_QQQQQQ")).toBe("PERSON_QQQQQQ")
  })

  it("skips a malformed pattern and an empty name, and treats a name as text, not a pattern", () => {
    const { texts } = maskTexts(["a+b (x) Dana"], ["", "(x", "Dana"], {
      bad: "(",
      extra: "a\\+b",
    })
    expect(texts[0]).toMatch(/^OTHER_[A-Z]{6} \(x\) PERSON_[A-Z]{6}$/)
  })
})

describe("restoreJson", () => {
  it("keeps the reply valid JSON when an original holds a quote or a backslash", () => {
    const original = 'Dana "D\\" Reyes'
    const restored = restoreJson(
      '{"lines":[{"text":"PERSON_AAAAAA paid","cites":["m1"]}]}',
      (text) => text.replace("PERSON_AAAAAA", original)
    )
    expect(JSON.parse(restored)).toEqual({
      lines: [{ text: `${original} paid`, cites: ["m1"] }],
    })
  })

  it("restores a reply that is not JSON as text", () => {
    expect(restoreJson("not json X", (t) => t.replace("X", "Dana"))).toBe(
      "not json Dana"
    )
  })
})
