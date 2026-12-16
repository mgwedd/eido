import { act } from "react"
import { button } from "./upload-harness"
import { waitUntil } from "./wait-until"

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Clicks the button with this label or `aria-label`, and lets React render what followed. */
async function press(container: HTMLElement, name: string) {
  await act(async () => {
    button(container, name).click()
    await tick()
  })
}

/** Types into the collection name input the way a keystroke does. */
async function typeName(container: HTMLElement, value: string) {
  const input = container.querySelector<HTMLInputElement>(
    'input[aria-label="Collection name"]'
  )
  if (input === null) throw new Error("no name input")
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )
  await act(async () => {
    descriptor?.set?.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
    await tick()
  })
}

async function submitForm(container: HTMLElement) {
  const form = container.querySelector("form")
  if (form === null) throw new Error("no form")
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    await tick()
  })
}

/** The trimmed text of the first element matching the selector, or null when there is none. */
const textOf = (container: HTMLElement, selector: string) =>
  container.querySelector(selector)?.textContent?.trim() ?? null

/** Waits until the open collection's documents are on the page. */
const membersShown = (container: HTMLElement) =>
  waitUntil(
    () => container.querySelector('[aria-label^="Documents in "]') !== null,
    "the collection's documents did not load"
  )

export { membersShown, press, submitForm, textOf, tick, typeName }
