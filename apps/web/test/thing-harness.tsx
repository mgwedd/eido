import { act, useState, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, vi } from "vitest"
import {
  OpenThingProvider,
  ThingTitleProvider,
  type Open,
} from "../components/things/context"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

/** What the chat draws around a card: a title when the card gives one, and what opening does. */
export function Shell({
  open = () => undefined,
  children,
}: {
  open?: Open
  children: ReactNode
}) {
  const [title, setTitle] = useState<string | null>(null)
  return (
    <OpenThingProvider value={open}>
      <ThingTitleProvider value={setTitle}>
        {title === null ? null : <h2>{title}</h2>}
        {children}
      </ThingTitleProvider>
    </OpenThingProvider>
  )
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

type Answer = unknown

/** One request the page made, with its path and query apart. */
export interface Asked {
  method: string
  path: string
  query: Record<string, string>
  body: unknown
}

export const NETWORK_DOWN = Symbol("network down")

/**
 * Answers `fetch` by path: a `Response`, a promise of one, `NETWORK_DOWN`, or a body to send as
 * JSON. A path nobody answers is a 404. Returns every request made.
 */
export function answerFetch(answer: (asked: Asked) => Answer): Asked[] {
  const asked: Asked[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        window.location.origin
      )
      const request: Asked = {
        method: init?.method ?? "GET",
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body:
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as unknown)
            : null,
      }
      asked.push(request)
      const body = await answer(request)
      if (init?.signal?.aborted === true)
        throw new DOMException("aborted", "AbortError")
      if (body === NETWORK_DOWN) throw new TypeError("network")
      if (body instanceof Response) return body
      return body === undefined
        ? new Response(null, { status: 404 })
        : Response.json(body)
    })
  )
  return asked
}

export const refusal = (code: string, status: number): Response =>
  Response.json({ error: { code, message: "for the log" } }, { status })

/** A page for one card, made before each test and gone after it. */
export function cardPage() {
  let container: HTMLElement
  let root: Root
  const open = vi.fn<Open>()
  let away = 0

  beforeEach(() => {
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })
  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    open.mockClear()
    away = 0
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  const settle = () => act(tick)
  const find = (name: string) =>
    [...container.querySelectorAll<HTMLElement>("button, a")].filter(
      (el) =>
        el.getAttribute("aria-label") === name || el.textContent.trim() === name
    )
  const get = (name: string): HTMLElement => {
    const [found] = find(name)
    if (found === undefined) throw new Error(`nothing to press named ${name}`)
    return found
  }

  return {
    open,
    settle,
    find,
    get,
    el: () => container,
    text: () => container.textContent,
    title: () => container.querySelector("h2")?.textContent ?? null,
    alert: () => container.querySelector("[role=alert]")?.textContent ?? null,
    href: (name: string) => get(name).getAttribute("href"),
    rows: (list: string) =>
      [...container.querySelectorAll(`ul[aria-label="${list}"] > li`)].map(
        (row) => row.textContent
      ),
    async show(tree: ReactNode) {
      act(() => root.render(<Shell open={open}>{tree}</Shell>))
      await settle()
      await settle()
    },
    async press(name: string) {
      act(() => get(name).click())
      await settle()
    },
    async type(label: string, value: string) {
      const input = container.querySelector<HTMLInputElement>(
        `input[aria-label="${label}"]`
      )
      if (input === null) throw new Error(`no field ${label}`)
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value"
        )?.set?.call(input, value)
        input.dispatchEvent(new Event("input", { bubbles: true }))
      })
      await settle()
    },
    async submit() {
      act(() => {
        container
          .querySelector("form")
          ?.dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true })
          )
      })
      await settle()
    },
    async key(key: string, init: KeyboardEventInit = {}) {
      const event = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      })
      act(() => {
        ;(document.activeElement ?? document.body).dispatchEvent(event)
      })
      await settle()
      return event
    },
    /** The owner comes back after a while: lists read again. */
    async comeBack() {
      away += 60_000
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + away)
      act(() => {
        window.dispatchEvent(new Event("focus"))
      })
      clock.mockRestore()
      await settle()
    },
  }
}
