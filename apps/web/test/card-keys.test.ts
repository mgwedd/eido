// @vitest-environment happy-dom
import { afterEach, describe, expect, test } from "vitest"
import { isKeyForCard } from "../lib/card-keys"

afterEach(() => document.body.replaceChildren())

/** Two cards in their frames as the chat draws them, the box under them, and the second one's root. */
function chat() {
  document.body.innerHTML = `
    <section data-thing="replies" tabindex="-1"><div data-card-keys="j k"><button id="first"></button></div></section>
    <section data-thing="waiting" tabindex="-1" id="frame"><div data-card-keys="j k a" id="root"><button id="inside"></button></div></section>
    <button id="chip"></button><textarea id="box"></textarea>`
  return document.getElementById("root")
}
const hears = (key: string, focused?: string) => {
  const root = chat()
  if (focused !== undefined) document.getElementById(focused)?.focus()
  const event = new KeyboardEvent("keydown", { key, bubbles: true })
  let heard = false
  document.body.addEventListener(
    "keydown",
    (pressed) => (heard = isKeyForCard(pressed, root)),
    { once: true }
  )
  ;(document.activeElement ?? document.body).dispatchEvent(event)
  return heard
}

const DECIDES = ["a", "c", "r", "e", "s", "d", "m", "Enter", "Escape"]

describe("which card a bare key is for", () => {
  test.each(DECIDES)("%s needs the focus in the card", (key) => {
    expect(hears(key)).toBe(false)
    expect(hears(key, "chip")).toBe(false)
    expect(hears(key, "first")).toBe(false)
    expect(hears(key, "box")).toBe(false)
    expect(hears(key, "inside")).toBe(true)
    // The frame has the focus once the owner opened the card.
    expect(hears(key, "frame")).toBe(true)
  })

  test.each(["j", "k"])(
    "%s also moves in the last card, unless in hand",
    (key) => {
      expect(hears(key)).toBe(true)
      expect(hears(key, "chip")).toBe(true)
      expect(hears(key, "first")).toBe(false)
      expect(hears(key, "box")).toBe(false)
    }
  )
})
