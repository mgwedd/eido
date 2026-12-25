// @vitest-environment happy-dom
import { afterEach, describe, expect, test } from "vitest"
import {
  GO_KEYS,
  isInteractiveTarget,
  isShortcutEvent,
  isTypingTarget,
  legendGroups,
} from "../lib/shortcuts"

afterEach(() => {
  document.body.innerHTML = ""
})

function press(
  init: KeyboardEventInit,
  target: HTMLElement = document.body
): KeyboardEvent {
  let seen: KeyboardEvent | undefined
  const listener = (event: KeyboardEvent) => {
    seen = event
  }
  document.addEventListener("keydown", listener)
  target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }))
  document.removeEventListener("keydown", listener)
  if (!seen) throw new Error("no keydown seen")
  return seen
}

describe("typing targets", () => {
  test.each(["input", "textarea", "select"])("%s is a typing target", (tag) => {
    expect(isTypingTarget(document.createElement(tag))).toBe(true)
  })

  test("a button is not a typing target but is interactive", () => {
    const button = document.createElement("button")
    expect(isTypingTarget(button)).toBe(false)
    expect(isInteractiveTarget(button)).toBe(true)
  })

  test("an element inside a link is interactive", () => {
    const link = document.createElement("a")
    link.href = "/queue"
    const inner = document.createElement("span")
    link.append(inner)
    expect(isInteractiveTarget(inner)).toBe(true)
  })

  test("plain text and non-elements are neither", () => {
    expect(isTypingTarget(document.createElement("div"))).toBe(false)
    expect(isInteractiveTarget(document.createElement("div"))).toBe(false)
    expect(isTypingTarget(null)).toBe(false)
    expect(isInteractiveTarget(null)).toBe(false)
  })

  test("an editable element is a typing target", () => {
    const editable = document.createElement("div")
    Object.defineProperty(editable, "isContentEditable", { value: true })
    expect(isTypingTarget(editable)).toBe(true)
  })
})

describe("isShortcutEvent", () => {
  test("a bare key on the page counts", () => {
    expect(isShortcutEvent(press({ key: "j" }))).toBe(true)
  })

  test("a key typed into an input does not count", () => {
    const input = document.createElement("input")
    document.body.append(input)
    expect(isShortcutEvent(press({ key: "j" }, input))).toBe(false)
  })

  test.each([{ metaKey: true }, { ctrlKey: true }, { altKey: true }])(
    "a key with %o held does not count",
    (modifier) => {
      expect(isShortcutEvent(press({ key: "a", ...modifier }))).toBe(false)
    }
  )

  test("shift alone still counts, so ? works", () => {
    expect(isShortcutEvent(press({ key: "?", shiftKey: true }))).toBe(true)
  })

  test("a key that was already handled does not count", () => {
    expect(isShortcutEvent(press({ key: "a", cancelable: true }))).toBe(true)
    const handled = new KeyboardEvent("keydown", {
      key: "a",
      cancelable: true,
    })
    handled.preventDefault()
    expect(isShortcutEvent(handled)).toBe(false)
  })

  test("nothing counts while a dialog is open", () => {
    const dialog = document.createElement("div")
    dialog.setAttribute("role", "dialog")
    document.body.append(dialog)
    expect(isShortcutEvent(press({ key: "a" }))).toBe(false)
  })
})

describe("the key map", () => {
  test("the go-to keys are the ones the old pages had", () => {
    expect(GO_KEYS.map(({ key, kind }) => `${key} ${kind}`)).toEqual([
      "t day",
      "q waiting",
      "l bills",
      "d documents",
      "a done",
      "p you",
      "s look",
    ])
  })

  test("the legend lists the approval keys that are built, edit included", () => {
    const waiting = legendGroups().find(
      (group) => group.title === "Waiting for you"
    )
    expect(waiting?.items.map((item) => item.keys.join(" "))).toEqual([
      "j",
      "k",
      "Enter",
      "a",
      "e",
      "r",
      "s",
      "Esc",
    ])
  })
})

test("the legend lists the theme key under Anywhere", () => {
  const anywhere = legendGroups().find((group) => group.title === "Anywhere")
  expect(
    anywhere?.items.map((item) => `${item.keys.join(" ")}: ${item.label}`)
  ).toEqual([
    "/: Type a message",
    "↵: Send",
    "⇧ ↵: New line",
    "Esc: Leave the box, or full size",
    "?: Show shortcuts",
    "d: Toggle theme",
  ])
})

test("no key of a card also does something everywhere, so one press does one thing", () => {
  const keysOf = (titles: readonly string[]) =>
    legendGroups()
      .filter(({ title }) => titles.includes(title))
      .flatMap(({ items }) => items.flatMap(({ keys }) => keys))
      .filter((key) => /^[a-z]$/.test(key))
  const everywhere = new Set([...keysOf(["Anywhere"]), "g"])
  expect(
    keysOf(["Waiting for you", "Replies you owe"]).filter((key) =>
      everywhere.has(key)
    )
  ).toEqual([])
})

test("the legend lists the Replies you owe keys", () => {
  const replies = legendGroups().find(
    (group) => group.title === "Replies you owe"
  )
  expect(
    replies?.items.map((item) => `${item.keys.join(" ")}: ${item.label}`)
  ).toEqual([
    "j: Next",
    "k: Previous",
    "Enter: Open it",
    "Esc: Close it",
    "m: Done, or Clear a text",
  ])
})
