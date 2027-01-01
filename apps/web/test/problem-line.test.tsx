// @vitest-environment happy-dom
import type { ReactNode } from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test } from "vitest"
import { TurnReply } from "../components/ask-reply"
import { ReadProblem } from "../components/day-section"
import { LoadMore } from "../components/list-parts"
import { Note } from "../components/replies/parts"
import { NoticeLine } from "../components/settings-parts"
import { UnlockCard } from "../components/unlock-view"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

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
})

const noop = () => undefined

test.each<[string, ReactNode, string]>([
  [
    "a question that failed",
    <TurnReply
      key="ask"
      turn={{ status: "error", question: "Lorem", reason: "other" }}
      offline={false}
      signalCounts={new Map()}
      onCancel={noop}
      onRetry={noop}
      onCheck={noop}
      onProposed={noop}
    />,
    "eido couldn't answer this.",
  ],
  [
    "a part of the day that failed",
    <ReadProblem key="day" text="Couldn't load lorem." onRetry={noop} />,
    "Couldn't load lorem.",
  ],
  [
    "a list that failed",
    <LoadMore key="list" more="error" hasNext onLoadMore={noop} />,
    "Couldn't load more.",
  ],
  [
    "a setting that was not saved",
    <NoticeLine key="setting" notice={{ role: "alert", text: "Not saved." }} />,
    "Not saved.",
  ],
  [
    "a reply that did not go",
    <Note key="reply" alert>
      Not sent.
    </Note>,
    "Not sent.",
  ],
  [
    "an unlock that was refused",
    <UnlockCard
      key="unlock"
      state={{ status: "rejected", message: "Passkey refused." }}
      host={null}
      onUnlock={noop}
      onRetry={noop}
    />,
    "Passkey refused.",
  ],
])("%s is said in ink, and only its mark is red", (_, tree, words) => {
  act(() => root.render(tree))
  const alert = container.querySelector('[role="alert"]')
  expect(alert?.textContent).toBe(words)
  const red = [...container.querySelectorAll(".text-destructive")]
  expect(red.map((mark) => mark.textContent)).toEqual([""])
  expect(alert?.contains(red[0] ?? null)).toBe(true)
  expect(red[0]?.querySelector("svg")).not.toBeNull()
})
