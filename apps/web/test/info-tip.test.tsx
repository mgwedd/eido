// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { Dialog, DialogContent, DialogTitle } from "@eido/ui/components/dialog"
import { InfoTip } from "../components/info-tip"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const TEXT = "Marks this version as the one eido trusts."

let container: HTMLElement
let root: Root
/** The watcher of the open tip's button, told what a browser would tell it. */
let watcher: { seen: (visible: boolean) => void; target: Element } | null

beforeEach(() => {
  watcher = null
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        private tell: (entries: { isIntersecting: boolean }[]) => void
      ) {}
      observe(target: Element) {
        watcher = {
          target,
          seen: (isIntersecting) => this.tell([{ isIntersecting }]),
        }
      }
      disconnect() {
        watcher = null
      }
    }
  )
  container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40))
  })

const show = async (ui: React.ReactNode) => {
  act(() => root.render(ui))
  await settle()
}

const plain = (
  <>
    <button type="button">Before</button>
    <InfoTip label="What Re-pin does">{TEXT}</InfoTip>
    <button type="button">After</button>
  </>
)

const byText = (text: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent === text)!
const button = () =>
  document.querySelector<HTMLButtonElement>(
    'button[aria-label="What Re-pin does"]'
  )!
/** The open tip, or null. */
const tip = () =>
  document.querySelector<HTMLElement>('[data-slot="popover-content"]')
/** What a screen reader says of an element: its name, then its description. */
const spoken = (el: Element) => {
  const id = el.getAttribute("aria-describedby")
  return [
    el.getAttribute("aria-label"),
    id === null ? null : document.getElementById(id)?.textContent,
  ]
}

const pointer = (el: Element, type: string, pointerType: string) =>
  el.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerType,
      width: 20,
      height: 20,
      pressure: 0.5,
    })
  )

/** A press as a finger or a mouse makes it. */
async function press(el: HTMLElement, pointerType: "touch" | "mouse") {
  act(() => {
    pointer(el, "pointerdown", pointerType)
    el.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true })
    )
    pointer(el, "pointerup", pointerType)
    el.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, cancelable: true })
    )
    el.dispatchEvent(
      new PointerEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 1,
        pointerType,
      })
    )
  })
  await settle()
}

const key = (el: Element, type: "keydown" | "keyup", name: string) =>
  el.dispatchEvent(
    new KeyboardEvent(type, { key: name, bubbles: true, cancelable: true })
  )

/** Tab from one element to another, as a browser does it: down on one, up on the other. */
async function tab(from: HTMLElement, to: HTMLElement) {
  act(() => {
    from.focus()
    key(from, "keydown", "Tab")
  })
  act(() => {
    to.focus()
    key(to, "keyup", "Tab")
  })
  await settle()
}

async function escape() {
  const at = document.activeElement ?? document.body
  let event!: KeyboardEvent
  act(() => {
    event = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    at.dispatchEvent(event)
    key(at, "keyup", "Escape")
  })
  await settle()
  return event
}

test("the button says what it explains, and its text is not on the page until asked", async () => {
  await show(plain)
  expect(button().textContent).toBe("")
  expect(button().getAttribute("aria-expanded")).toBe("false")
  expect(document.body.textContent).not.toContain(TEXT)
})

test("a tap opens it with the focus on the text, so it is read out", async () => {
  await show(plain)
  await press(button(), "touch")
  expect(document.activeElement).toBe(tip())
  expect(spoken(tip()!)).toEqual(["What Re-pin does", TEXT])
  expect(button().getAttribute("aria-expanded")).toBe("true")
})

test("a second tap closes it", async () => {
  await show(plain)
  await press(button(), "touch")
  await press(button(), "touch")
  expect(tip()).toBeNull()
})

test("the mouse over it opens it and takes no focus; away from it closes it", async () => {
  await show(plain)
  byText("Before").focus()
  act(() => {
    pointer(button(), "pointerenter", "mouse")
    button().dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))
    button().dispatchEvent(new MouseEvent("mouseenter"))
    button().dispatchEvent(new MouseEvent("mousemove", { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400))
  })
  expect(tip()?.textContent).toBe(TEXT)
  expect(document.activeElement).toBe(byText("Before"))
  const away = { bubbles: true, clientX: 900, clientY: 900 }
  act(() => {
    button().dispatchEvent(
      new MouseEvent("mouseout", { ...away, relatedTarget: document.body })
    )
    button().dispatchEvent(
      new MouseEvent("mouseleave", { ...away, relatedTarget: document.body })
    )
    document.body.dispatchEvent(new MouseEvent("mousemove", away))
  })
  await settle()
  expect(tip()).toBeNull()
})

test("a finger that only passes over it does not open it", async () => {
  await show(plain)
  act(() => {
    pointer(button(), "pointerenter", "touch")
    button().dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))
    button().dispatchEvent(new MouseEvent("mousemove", { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400))
  })
  expect(tip()).toBeNull()
})

test("Tab to it opens it and stays on the button, which then carries the text", async () => {
  await show(plain)
  await tab(byText("Before"), button())
  expect(tip()?.textContent).toBe(TEXT)
  expect(document.activeElement).toBe(button())
  expect(spoken(button())).toEqual(["What Re-pin does", TEXT])
})

test("Tab past it closes it before the focus moves, so it is one stop and never a trap", async () => {
  await show(plain)
  await tab(byText("Before"), button())
  act(() => void key(button(), "keydown", "Tab"))
  expect(button().getAttribute("aria-expanded")).toBe("false")
  // Nothing that takes the focus is left between it and what comes next.
  expect(button().nextElementSibling).toBe(byText("After"))
  act(() => {
    byText("After").focus()
    key(byText("After"), "keyup", "Tab")
  })
  await settle()
  expect(tip()).toBeNull()
  expect(document.activeElement).toBe(byText("After"))
})

test("Enter on the button Tab opened keeps it open and reads it; a second one closes it", async () => {
  await show(plain)
  await tab(byText("Before"), button())
  act(() => button().click())
  await settle()
  expect(document.activeElement).toBe(tip())
  act(() => button().click())
  await settle()
  expect(tip()).toBeNull()
})

test("a dialog that gives the focus to it does not open it", async () => {
  await show(plain)
  act(() => {
    button().focus()
    key(button(), "keyup", "Enter")
  })
  await settle()
  expect(tip()).toBeNull()
})

test("coming back to the window with Alt and Tab does not open it", async () => {
  await show(plain)
  act(() => {
    button().focus()
    button().dispatchEvent(
      new KeyboardEvent("keyup", { key: "Tab", altKey: true, bubbles: true })
    )
  })
  await settle()
  expect(tip()).toBeNull()
})

test("Escape closes it, gives the focus back and does not open it again", async () => {
  await show(plain)
  await press(button(), "touch")
  const event = await escape()
  expect(tip()).toBeNull()
  expect(document.activeElement).toBe(button())
  // What closes the full-size card leaves an Escape that something else used alone.
  expect(event.defaultPrevented).toBe(true)
})

test("a tap outside closes it", async () => {
  await show(plain)
  await press(button(), "touch")
  await press(document.body, "touch")
  expect(tip()).toBeNull()
})

test("scrolling its button out of sight closes it and gives the focus back", async () => {
  await show(plain)
  expect(watcher).toBeNull()
  await press(button(), "touch")
  expect(watcher?.target).toBe(button())
  act(() => watcher?.seen(true))
  await settle()
  expect(tip()).not.toBeNull()
  act(() => watcher?.seen(false))
  await settle()
  expect(tip()).toBeNull()
  expect(document.activeElement).toBe(button())
  expect(watcher).toBeNull()
})

test("in a dialog it can be read and pressed, and Escape closes it before the dialog", async () => {
  const closed = vi.fn()
  await show(
    <Dialog defaultOpen onOpenChange={closed}>
      <DialogContent>
        <DialogTitle>Edit</DialogTitle>
        <InfoTip label="What Re-pin does">{TEXT}</InfoTip>
      </DialogContent>
    </Dialog>
  )
  await press(button(), "touch")
  expect(tip()!.closest("[inert],[aria-hidden=true]")).toBeNull()
  await press(tip()!, "touch")
  expect(tip()).not.toBeNull()
  await escape()
  expect(tip()).toBeNull()
  expect(closed).not.toHaveBeenCalled()
  await escape()
  expect(closed).toHaveBeenCalledOnce()
})

test("it is a 44 px target that takes the room of a line of text", async () => {
  await show(plain)
  // 20 px in the row, and 12 px more to press on each side.
  expect(button().className).toContain("size-5")
  expect(button().className).toContain("after:-inset-3")
})

test("it is never wider than the room on the screen", async () => {
  await show(plain)
  await press(button(), "touch")
  expect(tip()!.className).toContain(
    "max-w-[min(18rem,var(--available-width))]"
  )
})

test("inside a form it does not submit it", async () => {
  const submitted = vi.fn((event: React.FormEvent) => event.preventDefault())
  await show(<form onSubmit={submitted}>{plain}</form>)
  await press(button(), "mouse")
  expect(submitted).not.toHaveBeenCalled()
  expect(tip()).not.toBeNull()
})
