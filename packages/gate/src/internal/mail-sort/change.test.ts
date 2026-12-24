import { describe, expect, it } from "vitest"
import { changeProblem } from "./change"

describe("what a change may ask for", () => {
  it.each([
    { to: "archive", read: false },
    { to: "stay", read: true },
    { to: "stay", label: "Receipts", read: false },
    { to: "folder", folder: "Travel 2026", read: true },
    { to: "folder", folder: "Reçus d'été", label: "Spam reports", read: false },
  ] as const)("allows %o", (change) => {
    expect(changeProblem(change)).toBeUndefined()
  })

  it.each([
    [{ to: "stay", read: false }, "to: the change does nothing"],
    [
      { to: "folder", read: true },
      "folder: belongs with to: folder, and only there",
    ],
    [
      { to: "archive", folder: "News", read: true },
      "folder: belongs with to: folder, and only there",
    ],
  ] as const)("refuses %o", (change, problem) => {
    expect(changeProblem(change)).toBe(problem)
  })

  const reserved = "is a name the mail service keeps for itself"
  it.each([
    ["Trash", reserved],
    ["SPAM", reserved],
    ["InBox", reserved],
    ["All  Mail", reserved],
    ["Deleted Items", reserved],
    // Full-width letters that a server may fold into the plain ones.
    ["Ｔｒａｓｈ", reserved],
    ["Recovered Messages (2)", reserved],
    ["[Gmail]", reserved],
    ["category_promotions", reserved],
    [" News", "has space around it"],
    ["News\u00a0", "has space around it"],
    ["Folders/News", "has a slash"],
    ["Ne\nws", "has a character that cannot be seen"],
    ["Tra\u200bsh", "has a character that cannot be seen"],
    ["\u202eswen", "has a character that cannot be seen"],
    // Hangul fillers, a grapheme joiner, a variation selector and an empty Braille pattern.
    ["\u3164", "has a character that cannot be seen"],
    ["Ne\uffa0ws", "has a character that cannot be seen"],
    ["Tra\u034fsh", "has a character that cannot be seen"],
    ["News\ufe0f", "has a character that cannot be seen"],
    ["\u2800", "has a character that cannot be seen"],
    ["   ", "has space around it"],
  ])("refuses %j as a label and as a folder", (name, problem) => {
    expect(changeProblem({ to: "archive", label: name, read: false })).toBe(
      `label: ${problem}`
    )
    expect(changeProblem({ to: "folder", folder: name, read: false })).toBe(
      `folder: ${problem}`
    )
  })
})
