// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { GateAccessView } from "@eido/schemas"
import { AccessReviewLine } from "../components/access-review-line"
import { EverythingDialog } from "../components/ask-everything"
import { PUT_OFF_KEY } from "../hooks/use-access-review"
import { useSettingsChanged } from "../hooks/use-settings-changed"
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
const onOpen = vi.fn()
const both = (
  <>
    <AccessReviewLine />
    <EverythingDialog
      open
      onOpenChange={() => undefined}
      queue={{ status: "ready", count: 0 }}
      onOpen={onOpen}
      onAsk={() => undefined}
      onLegend={() => undefined}
    />
  </>
)
/** The row of the Everything list, with what it says waits. */
const row = () => {
  const found = document.querySelector<HTMLElement>("#everything-access")
  if (found === null) throw new Error("no row")
  return found
}
const NAME = "Who gets what"
const MARKED = `${NAME}New defaults to answer`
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

test("new defaults are one line on the day and a mark on the row, both to the list", async () => {
  await show(due)
  expect(container.querySelector("p")?.textContent).toBe(
    "New defaults for Claude"
  )
  expect(links()).toEqual([["Choose", "/?open=access&review=1"]])
  expect(row().textContent).toBe(MARKED)
  act(() => row().click())
  expect(onOpen).toHaveBeenCalledWith("access", { review: "1" })
})

test.each([
  // Whoever turned the dial up before Apple's model was on it is asked about that alone.
  ["Apple’s model", { edition: 1, dial: 5 }],
  ["Claude", { edition: 1, dial: 0 }],
])("the line names %s when the defaults are for it", async (name, over) => {
  await show(
    accessView({
      rules: accessRules({ groups: [], lines: [], ...over }),
      chosen: over.dial === 5,
      review: true,
    })
  )
  expect(container.querySelector("p")?.textContent).toBe(
    `New defaults for ${name}`
  )
})

test("the line is put away for these defaults, and the mark stays", async () => {
  await show(due)
  act(() =>
    [...container.querySelectorAll("button")]
      .find((one) => one.getAttribute("aria-label") === "Not now")
      ?.click()
  )
  expect(links()).toEqual([])
  expect(row().textContent).toBe(MARKED)
  act(() => root.render(null))
  await show(due)
  expect(links()).toEqual([])
  // Newer defaults are another question.
  window.localStorage.setItem(PUT_OFF_KEY, "0")
  act(() => root.render(null))
  await show(due)
  expect(links()).toHaveLength(1)
})

test.each([
  ["they were answered", accessView({ ...due, review: false })],
  ["no assistant is linked", accessView({ ...due, nobody: true })],
  ["the rules failed their check", accessView({ ...due, verified: false })],
  ["the gate does not answer", undefined],
])("nothing shows when %s", async (_, view) => {
  await show(view)
  expect(container.textContent).toBe("")
  expect(row().textContent).toBe(NAME)
  onOpen.mockClear()
  act(() => row().click())
  expect(onOpen).toHaveBeenCalledWith("access")
})

test("an answer given in the access card takes the line off the day", async () => {
  let answered = (): void => undefined
  function OtherCard() {
    const changed = useSettingsChanged(() => undefined)
    React.useEffect(() => {
      answered = changed
    }, [changed])
    return null
  }
  stubOwnerGate({ "/access": json(200, due) })
  await act(async () => {
    root.render(
      <>
        <AccessReviewLine />
        <OtherCard />
      </>
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(links()).toHaveLength(1)
  stubOwnerGate({ "/access": json(200, accessView({ review: false })) })
  await act(async () => {
    answered()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(container.textContent).toBe("")
})

test("what an update stopped is said in the gate's order of things, or not at all", () => {
  const stopped = (...what: ("replies" | "questions")[]) =>
    stoppedWords({ ...due, stopped: what })
  expect(stopped("replies", "questions")).toBe(
    "Claude can’t ask eido questions or see who is owed a reply until you let it."
  )
  expect(stopped("replies")).toBe(
    "Claude can’t see who is owed a reply until you let it."
  )
  expect(stopped()).toBeUndefined()
  expect(stoppedWords(due)).toBeUndefined()
})

test("what waits is counted for one party in one area", () => {
  const waiting = [
    { party: "claude", area: "todos" as const, count: 2 },
    { party: "eido", area: "todos" as const, count: 5 },
  ]
  expect(waitingIn({ ...due, waiting }, "claude", "todos")).toBe(2)
  expect(waitingIn({ ...due, waiting }, "claude", "email")).toBe(0)
  expect(waitingIn(due, "claude", "todos")).toBeUndefined()
})
