// @vitest-environment happy-dom
import { act, createRef, useState } from "react"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { Textarea } from "../components/textarea"
import { cleanup, mount } from "../test-utils"

const LINE = 20
const BORDER = 2
/** How many letters fit in a line of the box. */
let columns = 10
let resized: () => void = () => undefined

/** Lays the box out as a browser does: a set height stands, and the text may not fit in it. */
function layOut(sizes: Partial<Record<string, (box: HTMLElement) => number>>) {
  for (const [name, get] of Object.entries(sizes))
    vi.spyOn(
      HTMLElement.prototype,
      name as "offsetHeight",
      "get"
    ).mockImplementation(function (this: HTMLElement) {
      return get?.(this) ?? 0
    })
}

const isBox = (el: HTMLElement): el is HTMLTextAreaElement =>
  el.tagName === "TEXTAREA"
const textHeight = (box: HTMLTextAreaElement) =>
  box.value
    .split("\n")
    .reduce((n, line) => n + Math.max(1, Math.ceil(line.length / columns)), 0) *
  LINE
const setHeight = (box: HTMLElement) =>
  box.style.height === "auto" || box.style.height === ""
    ? 4 * LINE + BORDER
    : parseFloat(box.style.height)

beforeEach(() => {
  columns = 10
  layOut({
    offsetHeight: (el) => (isBox(el) ? setHeight(el) : 300),
    clientHeight: (el) => setHeight(el) - BORDER,
    offsetWidth: () => columns * 8,
    scrollHeight: (el) =>
      isBox(el) ? Math.max(textHeight(el), setHeight(el) - BORDER) : 0,
  })
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized = callback
      }
      observe() {}
      disconnect() {
        resized = () => undefined
      }
    }
  )
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const without = () =>
  vi.stubGlobal("CSS", {
    supports: (property: string) => property !== "field-sizing",
  })
const box = () => {
  const found = document.querySelector("textarea")
  if (found === null) throw new Error("no text box")
  return found
}

test("without field-sizing the box is as high as all of its text, and shrinks with it", () => {
  without()
  let change: (text: string) => void = () => undefined
  function Reply() {
    const [text, setText] = useState("line\n".repeat(29) + "line")
    change = setText
    return <Textarea value={text} readOnly />
  }
  mount(<Reply />)
  expect(box().style.height).toBe(`${String(30 * LINE + BORDER)}px`)
  act(() => change("line\n".repeat(39) + "line"))
  expect(box().style.height).toBe(`${String(40 * LINE + BORDER)}px`)
  act(() => change("line\n".repeat(5) + "line"))
  expect(box().style.height).toBe(`${String(6 * LINE + BORDER)}px`)
  // What held the page in place meanwhile is gone.
  expect(box().parentElement?.style.minHeight).toBe("")
})

test("a narrower box breaks its lines again, and typing alone grows it too", () => {
  without()
  mount(<Textarea defaultValue={"a".repeat(100)} />)
  expect(box().style.height).toBe(`${String(10 * LINE + BORDER)}px`)
  columns = 5
  act(() => resized())
  expect(box().style.height).toBe(`${String(20 * LINE + BORDER)}px`)
  act(() => {
    box().value = "a".repeat(150)
    box().dispatchEvent(new Event("input", { bubbles: true }))
  })
  expect(box().style.height).toBe(`${String(30 * LINE + BORDER)}px`)
})

test("a browser that sizes the box itself is left to it", () => {
  mount(<Textarea value={"line\n".repeat(30)} readOnly />)
  expect(box().style.height).toBe("")
})

test("whoever asks for the box still gets it", () => {
  const ref = createRef<HTMLTextAreaElement>()
  mount(<Textarea ref={ref} defaultValue="Hello" />)
  expect(ref.current).toBe(box())
})
