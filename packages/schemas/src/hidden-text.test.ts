import { describe, expect, it } from "vitest"
import { hasHidden, plainName, withoutHidden } from "./hidden-text"

describe("hidden characters in a name", () => {
  it.each([
    ["a direction override", "Bills\u202e", "Bills"],
    ["a zero-width space", "Bil\u200bls", "Bills"],
    ["a joiner between letters", "Bil\u200dls", "Bills"],
    ["a variation selector on a letter", "Bills\ufe0f", "Bills"],
    ["a line break", "Bills\nNothing changes", "BillsNothing changes"],
    ["a line separator", "Bills\u2028", "Bills"],
    ["a filler", "\u3164", ""],
    ["an empty Braille pattern", "\u2800", ""],
    ["a lone surrogate", "Bills\ud83d", "Bills"],
    ["a tag character", "Bills\u{e0041}", "Bills"],
  ])("finds and drops %s", (_, name, clean) => {
    expect(hasHidden(name)).toBe(true)
    expect(withoutHidden(name)).toBe(clean)
  })

  it.each([
    "Bills",
    "Reçus été",
    "請求書",
    "חשבונות",
    "✈️ Travel",
    "👨‍👩‍👧 Family",
    "❤️",
    "🏴󠁧󠁢󠁳󠁣󠁴󠁿 Trip",
  ])("takes %s as it is", (name) => {
    expect(hasHidden(name)).toBe(false)
    expect(withoutHidden(name)).toBe(name)
  })
})

describe("names that look alike", () => {
  it.each([
    ["capitals", "MY MAIL"],
    ["a no-break space", "My\u00a0mail"],
    ["two spaces", "My  mail"],
    ["an ideographic space", "My\u3000mail"],
    ["full-width letters", "\uff2d\uff59 mail"],
    ["space around it", " My mail "],
  ])("are one with %s", (_, name) => {
    expect(plainName(name)).toBe("my mail")
  })

  it("are two when the words differ, and one however an accent is written", () => {
    expect(plainName("My mails")).toBe("my mails")
    expect(plainName("Mymail")).toBe("mymail")
    expect(plainName("Re\u0063\u0327us")).toBe("re\u00e7us")
  })
})
