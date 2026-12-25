// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test } from "vitest"
import { InfoTip } from "../components/info-tip"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() =>
    root.render(<InfoTip label="About topics">A topic is a guess.</InfoTip>)
  )
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const button = () => {
  const found = container.querySelector("button")
  if (found === null) throw new Error("no button")
  return found
}
const shown = () =>
  document.querySelector("[data-slot=tooltip-content]")?.textContent
const press = (pointerType: string) =>
  act(async () => {
    button().dispatchEvent(
      new PointerEvent("click", { bubbles: true, pointerType })
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

test("a screen reader reads the explanation without opening it", () => {
  expect(shown()).toBeUndefined()
  expect(button().getAttribute("aria-label")).toBe("About topics")
  expect(
    document.getElementById(button().getAttribute("aria-describedby") ?? "")
      ?.textContent
  ).toBe("A topic is a guess.")
})

test("a tap opens it and the next one puts it away", async () => {
  await press("touch")
  expect(shown()).toBe("A topic is a guess.")
  await press("touch")
  expect(shown()).toBeUndefined()
})

test("a click does not close what hovering has opened", async () => {
  await press("mouse")
  await press("mouse")
  expect(shown()).toBe("A topic is a guess.")
})
