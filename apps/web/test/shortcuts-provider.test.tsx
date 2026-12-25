// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import {
  ShortcutsProvider,
  useOpenLegend,
} from "../components/shortcuts-provider"
import { ThingActiveProvider } from "../components/things/context"
import { useKeydown } from "../hooks/use-keydown"
import { FULL_SIZE_ATTRIBUTE } from "../lib/shortcuts"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const onOpen = vi.fn()
const onEverything = vi.fn()
const onFocusBox = vi.fn()
const cardHeard = vi.fn<(key: string) => void>()

function LegendButton() {
  return <button onClick={useOpenLegend()}>Legend</button>
}
function CardKeys() {
  useKeydown((event) => {
    cardHeard(event.key)
  })
  return null
}

let container: HTMLElement
let root: Root

beforeEach(() => {
  vi.useFakeTimers()
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  act(() => {
    root.render(
      <ShortcutsProvider
        onOpen={onOpen}
        onEverything={onEverything}
        onFocusBox={onFocusBox}
      >
        <LegendButton />
        <input id="other" />
        <ThingActiveProvider value={false}>
          <CardKeys />
        </ThingActiveProvider>
      </ShortcutsProvider>
    )
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ""
  vi.clearAllMocks()
  vi.useRealTimers()
})

function press(key: string, target: HTMLElement = document.body) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
    )
  })
}

test.each([
  ["t", "day"],
  ["q", "waiting"],
  ["l", "bills"],
  ["a", "done"],
  ["d", "documents"],
  ["s", "look"],
  ["p", "you"],
])("g then %s opens %s", (second, href) => {
  press("g")
  press(second)
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(href)
})

test("g then an unmapped key opens nothing and the next key starts fresh", () => {
  press("g")
  press("z")
  press("q")
  expect(onOpen).not.toHaveBeenCalled()
})

test("the second key must arrive within the timeout", () => {
  press("g")
  act(() => {
    vi.advanceTimersByTime(2000)
  })
  press("q")
  expect(onOpen).not.toHaveBeenCalled()
})

test("typing g then q in a field never opens anything", () => {
  const field = document.getElementById("other") as HTMLElement
  press("g", field)
  press("q", field)
  expect(onOpen).not.toHaveBeenCalled()
})

test("a g typed in a field does not arm a go-to sequence", () => {
  const field = document.getElementById("other") as HTMLElement
  press("g", field)
  press("q")
  expect(onOpen).not.toHaveBeenCalled()
})

test("/ goes to the question box", () => {
  press("/")
  expect(onFocusBox).toHaveBeenCalledOnce()
})

test.each([{ metaKey: true }, { ctrlKey: true }])(
  "K with %o opens Everything, also from a field",
  (held) => {
    const field = document.getElementById("other") as HTMLElement
    act(() => {
      field.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", bubbles: true, ...held })
      )
    })
    expect(onEverything).toHaveBeenCalledOnce()
  }
)

test("a card that is not the active one hears no keys", () => {
  press("j")
  expect(cardHeard).not.toHaveBeenCalled()
})

test("a full-size card leaves the shortcuts working; a prompt over it does not", () => {
  const layer = document.createElement("div")
  layer.setAttribute("role", "dialog")
  layer.setAttribute(FULL_SIZE_ATTRIBUTE, "")
  document.body.append(layer)
  press("g")
  press("q")
  expect(onOpen).toHaveBeenCalledExactlyOnceWith("waiting")
  const prompt = document.createElement("div")
  prompt.setAttribute("role", "dialog")
  layer.append(prompt)
  press("g")
  press("t")
  expect(onOpen).toHaveBeenCalledOnce()
})

test("? opens the legend with every working shortcut", () => {
  press("?")
  const dialog = document.querySelector('[role="dialog"]')
  expect(dialog?.textContent).toContain("Keyboard shortcuts")
  expect(dialog?.textContent).toContain("Approve")
  expect(dialog?.textContent).toContain("Edit and approve")
  expect(dialog?.textContent).toContain("Everything")
})

test("while the legend is open, go-to keys do nothing", () => {
  press("?")
  press("g")
  press("q")
  expect(onOpen).not.toHaveBeenCalled()
})

test("a control can open the legend", () => {
  act(() => {
    container.querySelector("button")?.click()
  })
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    "Keyboard shortcuts"
  )
})
