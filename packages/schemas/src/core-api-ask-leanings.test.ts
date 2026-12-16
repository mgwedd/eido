import { describe, expect, test } from "vitest"
import { validateCoreApiAskLeanings } from "."

const counted = {
  since: "2026-09-14T08:00:00.000Z",
  questions: 4,
  routes: { search: 2, read: 1, propose: 1, chat: 0 },
  areas: { email: 3, calendar: 1, files: 0, things: 0 },
  order: ["email", "calendar", "files", "things"],
}

describe("ask leanings schema", () => {
  test("counts since a timestamp are accepted", () => {
    expect(validateCoreApiAskLeanings(counted).ok).toBe(true)
  })

  test("a null since is accepted when nothing is counted", () => {
    expect(
      validateCoreApiAskLeanings({ ...counted, since: null, questions: 0 }).ok
    ).toBe(true)
  })

  test("a negative count is rejected", () => {
    expect(
      validateCoreApiAskLeanings({
        ...counted,
        areas: { ...counted.areas, email: -1 },
      }).ok
    ).toBe(false)
  })

  test("an unknown route is rejected", () => {
    expect(
      validateCoreApiAskLeanings({
        ...counted,
        routes: { ...counted.routes, voice: 1 },
      }).ok
    ).toBe(false)
  })

  test("an order naming an unknown area is rejected", () => {
    expect(
      validateCoreApiAskLeanings({
        ...counted,
        order: ["email", "calendar", "files", "notes"],
      }).ok
    ).toBe(false)
  })
})
