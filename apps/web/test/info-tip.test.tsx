// @vitest-environment happy-dom
import { act } from "react"
import { beforeEach, describe, expect, test } from "vitest"
import { InfoTip } from "@/components/info-tip"
import { cardPerTest } from "./card-harness"

const card = cardPerTest()
const trigger = () => card.button("About mail") as HTMLButtonElement
const shown = () =>
  document.querySelector('[data-slot="tooltip-content"][data-open]')
    ?.textContent ?? null

const fire = (target: EventTarget, event: Event) =>
  act(() => {
    target.dispatchEvent(event)
  })
const pointer = (type: string, pointerType: string) =>
  new PointerEvent(type, { bubbles: true, pointerType })
const key = (name: string) =>
  new KeyboardEvent("keydown", { key: name, bubbles: true })

/** What a browser sends for a finger: no hover and no keyboard focus, then a mouse press and click. */
const tap = (target: HTMLElement) => {
  fire(target, pointer("pointerdown", "touch"))
  fire(target, pointer("pointerup", "touch"))
  fire(target, new MouseEvent("mousedown", { bubbles: true }))
  fire(target, new MouseEvent("mouseup", { bubbles: true }))
  act(() => target.click())
}

/** Leaving is noticed one turn later, so moving within the tip does not close it. */
const nextTurn = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

beforeEach(async () => {
  await card.render(
    <>
      <InfoTip label="About mail">Mail stays on this Mac.</InfoTip>
      <button>Elsewhere</button>
    </>
  )
})

describe("InfoTip", () => {
  test("a screen reader hears the text as the button's description before it is opened", () => {
    expect(shown()).toBeNull()
    const id = trigger().getAttribute("aria-describedby") ?? ""
    expect(document.getElementById(id)?.textContent).toBe(
      "Mail stays on this Mac."
    )
  })

  test("a tap opens it, and a second tap closes it", () => {
    tap(trigger())
    expect(shown()).toBe("Mail stays on this Mac.")
    tap(trigger())
    expect(shown()).toBeNull()
  })

  test("a tap somewhere else closes it", () => {
    tap(trigger())
    tap(card.button("Elsewhere") as HTMLButtonElement)
    expect(shown()).toBeNull()
  })

  test("Escape closes it", () => {
    tap(trigger())
    fire(document, key("Escape"))
    expect(shown()).toBeNull()
  })

  test("keyboard focus opens it, Enter keeps it, and leaving closes it", async () => {
    act(() => trigger().focus())
    expect(shown()).toBe("Mail stays on this Mac.")
    // Enter on a button is a click.
    act(() => trigger().click())
    expect(shown()).toBe("Mail stays on this Mac.")
    act(() => (card.button("Elsewhere") as HTMLButtonElement).focus())
    await nextTurn()
    expect(shown()).toBeNull()
  })
})
