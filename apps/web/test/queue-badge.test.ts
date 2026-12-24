import { describe, expect, test } from "vitest"
import { badgeText } from "../lib/queue/badge"

describe("badgeText", () => {
  test("hides the badge at zero", () => {
    expect(badgeText(0)).toBeNull()
  })

  test("shows the count as is up to 99", () => {
    expect(badgeText(1)).toBe("1")
    expect(badgeText(99)).toBe("99")
  })

  test("caps larger counts at 99+", () => {
    expect(badgeText(100)).toBe("99+")
  })
})
