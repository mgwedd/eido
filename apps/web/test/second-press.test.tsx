// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { ConfirmButton } from "../components/confirm/confirm-button"
import { useSecondPressOver, useStillFirst } from "../hooks/use-second-press"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root

beforeEach(() => {
  vi.useFakeTimers()
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  // The clock starts over, and with it what is known of the last press.
  pointer("pointerup")
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function Card({ shown, cameUp }: { shown: string | null; cameUp: boolean }) {
  return <output>{useSecondPressOver(shown, cameUp) ? "ready" : "off"}</output>
}
const show = (shown: string | null, cameUp = true) =>
  act(() => {
    root.render(<Card shown={shown} cameUp={cameUp} />)
  })
const wait = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms)
  })
const FRAME = 20
const state = () => container.textContent
const pointer = (type: string, init: PointerEventInit = {}) =>
  document.body.dispatchEvent(
    new PointerEvent(type, { bubbles: true, isPrimary: true, ...init })
  )

/** The page went to the background, or came back. */
const turned = () =>
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"))
  })

describe("what came up by itself", () => {
  test("takes a press only after a second on screen", () => {
    show("a")
    wait(980)
    expect(state()).toBe("off")
    wait(60)
    expect(state()).toBe("ready")
  })

  test("the second begins when there is something to see", () => {
    show(null)
    wait(5_000)
    expect(state()).toBe("off")
    show("a")
    wait(980)
    expect(state()).toBe("off")
    wait(60)
    expect(state()).toBe("ready")
  })

  test("and begins again on a page that comes back, since nobody saw it meanwhile", () => {
    const hidden = vi.spyOn(document, "visibilityState", "get")
    const frames = vi.spyOn(window, "requestAnimationFrame")
    show("a")
    wait(600)
    // A browser draws no frame for a page in the background.
    hidden.mockReturnValue("hidden")
    frames.mockReturnValue(0)
    turned()
    wait(60_000)
    expect(state()).toBe("off")
    hidden.mockReturnValue("visible")
    frames.mockRestore()
    turned()
    wait(980)
    expect(state()).toBe("off")
    wait(60)
    expect(state()).toBe("ready")
  })

  test("a press from before it is ready never counts, however long it is held", () => {
    show("a")
    wait(900)
    pointer("pointerdown", { buttons: 1 })
    wait(3_000)
    expect(state()).toBe("off")
    pointer("pointerup")
    // The click of a touch comes a little after the finger left.
    wait(300)
    expect(state()).toBe("off")
    wait(100)
    expect(state()).toBe("ready")
  })

  test("nor one that was let go just before", () => {
    show("a")
    wait(900)
    pointer("pointerdown", { buttons: 1 })
    pointer("pointerup")
    wait(300)
    expect(state()).toBe("off")
    wait(100)
    expect(state()).toBe("ready")
  })

  test("a mouse let go outside the window does not hold it back for good", () => {
    show("a")
    pointer("pointerdown", { buttons: 1 })
    wait(5_000)
    expect(state()).toBe("off")
    pointer("pointermove", { buttons: 0 })
    wait(800)
    expect(state()).toBe("ready")
  })
})

describe("what the owner opened", () => {
  test("needs no wait, but what takes its place does", () => {
    show("a", false)
    wait(FRAME)
    expect(state()).toBe("ready")
    show("b", false)
    expect(state()).toBe("off")
    wait(980)
    expect(state()).toBe("off")
    wait(60)
    expect(state()).toBe("ready")
  })

  test("a press that began while it still loaded does not land on it", () => {
    show(null, false)
    pointer("pointerdown", { buttons: 1 })
    show("a", false)
    wait(100)
    pointer("pointerup")
    expect(state()).toBe("off")
    wait(800)
    expect(state()).toBe("ready")
  })
})

test("it is the first one until another stood there, and never again", () => {
  function First({ what }: { what: string | null | undefined }) {
    return <output>{String(useStillFirst(what))}</output>
  }
  const seen = [undefined, "a", undefined, "a", "b", "a"].map((what) => {
    act(() => root.render(<First what={what} />))
    return state()
  })
  expect(seen).toEqual(["true", "true", "true", "true", "false", "false"])
})

describe("ConfirmButton", () => {
  const confirm = vi.fn()
  const button = () => container.querySelector("button")!
  beforeEach(() => {
    confirm.mockClear()
    act(() =>
      root.render(
        <ConfirmButton strength="tap" action="Approve" onConfirm={confirm} />
      )
    )
  })
  const click = (detail: number) =>
    act(() => {
      button().dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail })
      )
    })

  test("the second click of a double click confirms nothing", () => {
    // The first of the two was on what stood here before.
    click(2)
    expect(confirm).not.toHaveBeenCalled()
    click(1)
    expect(confirm).toHaveBeenCalledTimes(1)
    // A screen reader and the keyboard press it without a mouse.
    click(0)
    expect(confirm).toHaveBeenCalledTimes(2)
  })

  test("a held Enter does not press it again, and Tab still goes on", () => {
    const held = (key: string, repeat: boolean) => {
      const event = new KeyboardEvent("keydown", {
        key,
        repeat,
        bubbles: true,
        cancelable: true,
      })
      act(() => {
        button().dispatchEvent(event)
      })
      return event.defaultPrevented
    }
    expect(held("Enter", true)).toBe(true)
    expect(held("Enter", false)).toBe(false)
    expect(held("Tab", true)).toBe(false)
  })
})
