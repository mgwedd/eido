import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { vi } from "vitest"
import { waitUntil } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let mounted: { root: Root; container: HTMLElement } | null = null

export function mount(tree: ReactNode): HTMLElement {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  mounted = { root, container }
  act(() => root.render(tree))
  return container
}

export function unmount(): void {
  act(() => mounted?.root.unmount())
  mounted?.container.remove()
  mounted = null
  document.body.innerHTML = ""
  vi.unstubAllGlobals()
}

const name = (element: Element) =>
  (element.getAttribute("aria-label") ?? element.textContent ?? "").trim()

/** The control with this name anywhere on the page, a menu or a dialog included. */
export function control(label: string): HTMLElement | undefined {
  return [
    ...document.querySelectorAll<HTMLElement>(
      "button, a, [role='menuitemradio'], [role='tab']"
    ),
  ].find((element) => name(element) === label)
}

export function get(label: string): HTMLElement {
  const found = control(label)
  if (found === undefined)
    throw new Error(
      `no "${label}" on the page: ${document.body.textContent ?? ""}`
    )
  return found
}

export const click = (label: string) =>
  act(async () => {
    get(label).click()
    await Promise.resolve()
  })

export const shows = (text: string) =>
  waitUntil(
    () => (document.body.textContent ?? "").includes(text),
    `"${text}" never came`
  )

export const says = (text: string) =>
  (document.body.textContent ?? "").includes(text)

/** Types into a field the way a browser does, so React sees the change. */
export function type(field: Element | null, value: string): void {
  if (!(
    field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
  ))
    throw new Error("not a field")
  const proto =
    field instanceof HTMLInputElement
      ? HTMLInputElement.prototype
      : HTMLTextAreaElement.prototype
  act(() => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called on the field below
    const set = Object.getOwnPropertyDescriptor(proto, "value")?.set
    set?.call(field, value)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

export const press = (key: string, target?: Element | null, init = {}) =>
  act(async () => {
    ;(target ?? document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      })
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
