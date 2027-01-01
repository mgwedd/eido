// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test } from "vitest"
import { FlowLine, type Mark } from "../components/things/marks"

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

const draw = (mark: Mark, waited?: boolean) =>
  act(() =>
    root.render(
      <FlowLine from="You" to="Lorem" mark={mark} {...(waited && { waited })} />
    )
  )
const solid = () => container.querySelectorAll(".border-flow")
const dashed = () => container.querySelectorAll(".border-dashed")

test("the dashes fill in once what waited is so", () => {
  draw("waits", true)
  expect(solid()).toHaveLength(0)
  expect(dashed()).toHaveLength(1)
  draw("so", true)
  expect(solid()[0]?.classList.contains("motion-safe:animate-line-drawn")).toBe(
    true
  )
  // Where less motion is asked for there are no dashes at all: the line is solid at once.
  expect(dashed()).toHaveLength(1)
  expect(dashed()[0]?.classList.contains("hidden")).toBe(true)
  expect(dashed()[0]?.classList.contains("motion-safe:block")).toBe(true)
})

test("a line that was so already stands still, and a stopped one never fills in", () => {
  draw("so")
  expect(solid()).toHaveLength(1)
  expect(dashed()).toHaveLength(0)
  expect(container.innerHTML).not.toContain("animate-")
  draw("stopped", true)
  expect(solid()).toHaveLength(0)
  expect(container.innerHTML).not.toContain("animate-")
})
