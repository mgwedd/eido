// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest"
import { expiredUnlockUrl } from "../lib/auth/unlock"
import {
  openCardHref,
  readOpenCards,
  saveOpenCards,
  type KeptCard,
} from "../lib/open-cards"

afterEach(() => {
  vi.unstubAllGlobals()
  window.sessionStorage.clear()
})

const bills: KeptCard = {
  id: "1",
  kind: "bills",
  params: { status: "overdue" },
  folded: false,
}
const day: KeptCard = { id: "2", kind: "day", params: {}, folded: true }

test("cards read back as they were kept", () => {
  saveOpenCards([bills, day])
  expect(readOpenCards()).toEqual([bills, day])
})

test("what this version does not know is left out, a card or a parameter", () => {
  window.sessionStorage.setItem(
    "eido.cards",
    JSON.stringify([
      { ...bills, params: { status: "overdue", secret: "x", entity: 7 } },
      { ...day, kind: "gone" },
      { ...day, id: 4 },
      "day",
      null,
    ])
  )
  expect(readOpenCards()).toEqual([bills])
})

test.each(["{", "7", '{"0":1}'])("%s reads as no cards", (stored) => {
  window.sessionStorage.setItem("eido.cards", stored)
  expect(readOpenCards()).toEqual([])
})

test("blocked storage keeps nothing and breaks nothing", () => {
  const blocked = () => {
    throw new DOMException("blocked", "SecurityError")
  }
  vi.stubGlobal("sessionStorage", { setItem: blocked, getItem: blocked })
  saveOpenCards([bills])
  expect(readOpenCards()).toEqual([])
})

test("after a session ended the owner comes back to the newest open card", () => {
  saveOpenCards([bills, day])
  expect(openCardHref()).toBe("/?open=bills&status=overdue")
  expect(expiredUnlockUrl("/")).toBe(
    "/unlock?next=%2F%3Fopen%3Dbills%26status%3Doverdue&expired=1"
  )
  saveOpenCards([])
  expect(expiredUnlockUrl("/")).toBe("/unlock?next=%2F&expired=1")
  expect(expiredUnlockUrl("//elsewhere.invalid")).toBe(
    "/unlock?next=%2F&expired=1"
  )
})
