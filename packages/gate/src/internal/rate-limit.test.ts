import { expect, it } from "vitest"
import { allowAttempt, attemptsLeft, refundAttempt } from "./rate-limit"
import type { RateState } from "./rate-limit"

it("allows `limit` attempts in a window and refuses the next", () => {
  const state: RateState = new Map()
  const results = [0, 1, 2, 3].map((t) => allowAttempt(state, "k", t, 3, 1000))
  expect(results).toEqual([true, true, true, false])
})

it("starts a new window once the old one has ended", () => {
  const state: RateState = new Map()
  for (let t = 0; t < 5; t++) allowAttempt(state, "k", t, 3, 1000)
  expect(allowAttempt(state, "k", 999, 3, 1000)).toBe(false)
  expect(allowAttempt(state, "k", 1000, 3, 1000)).toBe(true)
})

it("counts keys separately and forgets ended windows", () => {
  const state: RateState = new Map()
  allowAttempt(state, "a", 0, 1, 1000)
  expect(allowAttempt(state, "a", 1, 1, 1000)).toBe(false)
  expect(allowAttempt(state, "b", 1, 1, 1000)).toBe(true)
  allowAttempt(state, "b", 5000, 1, 1000)
  expect([...state.keys()]).toEqual(["b"])
})

it("takes back a refunded attempt, and never below none", () => {
  const state: RateState = new Map()
  allowAttempt(state, "k", 0, 1, 1000)
  refundAttempt(state, "k")
  expect(allowAttempt(state, "k", 1, 1, 1000)).toBe(true)
  expect(allowAttempt(state, "k", 2, 1, 1000)).toBe(false)
  refundAttempt(state, "other")
  const fresh: RateState = new Map([["k", { start: 0, count: 0 }]])
  refundAttempt(fresh, "k")
  expect(fresh.get("k")).toEqual({ start: 0, count: 0 })
})

it("says how many attempts are left, and counts none by saying it", () => {
  const state: RateState = new Map()
  const left = (t: number) => attemptsLeft(state, "k", t, 2, 1000)
  expect(left(0)).toBe(2)
  allowAttempt(state, "k", 0, 2, 1000)
  expect([left(1), left(1)]).toEqual([1, 1])
  allowAttempt(state, "k", 1, 2, 1000)
  allowAttempt(state, "k", 2, 2, 1000)
  expect(left(999)).toBe(0)
  expect(left(1000)).toBe(2)
})
