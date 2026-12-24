import { describe, expect, it } from "vitest"
import { hasHidden, withoutHidden } from "./hidden-text"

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
