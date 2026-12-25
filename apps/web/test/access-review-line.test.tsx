// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { GateAccessView } from "@eido/schemas"
import {
  AccessReviewLine,
  AccessReviewMark,
} from "../components/access-review-line"
import { PUT_OFF_KEY } from "../hooks/use-access-review"
import { stoppedWords, waitingIn } from "../lib/access/extra"
import { accessRules, accessView } from "./fixtures/access"
import { json, stubOwnerGate } from "./owner-gate"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: string
    children: React.ReactNode
  }) => <a href={href}>{children}</a>,
}))

let container: HTMLElement
let root: Root
beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  window.localStorage.clear()
  vi.unstubAllGlobals()
})

const due = accessView({
  rules: accessRules({ dial: 0, groups: [], lines: [] }),
  chosen: false,
  review: true,
})
const both = (
  <>
    <AccessReviewLine />
    <AccessReviewMark />
  </>
)
async function show(view: GateAccessView | undefined) {
  stubOwnerGate({ "/access": view ? json(200, view) : json(503, {}) })
  await act(async () => {
    root.render(both)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
const links = () =>
  [...container.querySelectorAll("a")].map((a) => [
    a.textContent,
    a.getAttribute("href"),
  ])

test("new defaults are one line on Today and a mark in Settings, both to the list", async () => {
  await show(due)
  expect(container.querySelector("p")?.textContent).toBe(
    "New defaults for Claude wait for your answer. Choose"
  )
  expect(links()).toEqual([
    ["Choose", "/settings/access?review=1"],
    ["New defaults to answer", "/settings/access?review=1"],
  ])
})

test("the line is put away for these defaults, and the mark stays", async () => {
  await show(due)
  act(() =>
    container.querySelector<HTMLElement>("[aria-label='Not now']")?.click()
  )
  expect(links().map(([name]) => name)).toEqual(["New defaults to answer"])
  act(() => root.render(null))
  await show(due)
  expect(links()).toHaveLength(1)
  // Newer defaults are another question.
  window.localStorage.setItem(PUT_OFF_KEY, "0")
  act(() => root.render(null))
  await show(due)
  expect(links()).toHaveLength(2)
})

test.each([
  ["they were answered", accessView({ ...due, review: false })],
  ["the rules failed their check", accessView({ ...due, verified: false })],
  ["the gate does not answer", undefined],
])("nothing shows when %s", async (_, view) => {
  await show(view)
  expect(container.textContent).toBe("")
})

test("what an update stopped is said in the gate's order of things, or not at all", () => {
  const stopped = (...what: ("replies" | "questions")[]) =>
    stoppedWords({ ...due, stopped: what })
  expect(stopped("replies", "questions")).toBe(
    "Claude can’t ask Eido questions or see who is owed a reply until you let it."
  )
  expect(stopped("replies")).toBe(
    "Claude can’t see who is owed a reply until you let it."
  )
  expect(stopped()).toBeUndefined()
  expect(stoppedWords(due)).toBeUndefined()
})

test("what waits in the Queue is counted for one party in one area", () => {
  const waiting = [
    { party: "claude", area: "todos" as const, count: 2 },
    { party: "eido", area: "todos" as const, count: 5 },
  ]
  expect(waitingIn({ ...due, waiting }, "claude", "todos")).toBe(2)
  expect(waitingIn({ ...due, waiting }, "claude", "email")).toBe(0)
  expect(waitingIn(due, "claude", "todos")).toBeUndefined()
})
