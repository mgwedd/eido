import type { ReactNode } from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, vi } from "vitest"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const urlOf = (input: Parameters<typeof fetch>[0]) =>
  typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url

type Answer = () => Response | Promise<Response>
/** What the gate answers for each path; a test changes it between calls. */
export type Table = Record<string, Answer>

export const refusal = (status: number, code: string, message = code) =>
  Response.json({ code, message }, { status })

export const json =
  (value: unknown, status = 200): Answer =>
  () =>
    Response.json(value, { status })

export const offline: Answer = () => Promise.reject(new TypeError("network"))

/** Answers each gate path from `table`, and 404 for any other. */
export function stubGate(table: Table) {
  const spy = vi.fn<typeof fetch>((input) => {
    const answer = table[urlOf(input).replace("/api/gate", "")]
    return Promise.resolve(answer ? answer() : refusal(404, "not_found"))
  })
  vi.stubGlobal("fetch", spy)
  return {
    /** The bodies posted to one path, in order. */
    posted: (path: string): unknown[] =>
      spy.mock.calls
        .filter(([url]) => urlOf(url) === `/api/gate${path}`)
        .filter(([, init]) => init?.method === "POST")
        .map(([, init]) =>
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as unknown)
            : undefined
        ),
    reads: (path: string): number =>
      spy.mock.calls.filter(
        ([url, init]) =>
          urlOf(url) === `/api/gate${path}` && init?.method !== "POST"
      ).length,
  }
}

// Kept from before any test fakes the clock: hashing and the like finish in real time.
const realTimeout = globalThis.setTimeout
const DEADLINE_MS = 15_000

/** Lets promises that are ready settle, without real or fake time passing. */
export async function settle(turns = 40): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < turns; turn += 1) await Promise.resolve()
  })
}

/** Mounts a card per test and gives the usual ways to look at it and press things. */
export function cardPerTest() {
  let container: HTMLElement
  let root: Root
  beforeEach(() => {
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })
  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
    sessionStorage.clear()
  })
  const all = (selector: string) => [
    ...container.querySelectorAll<HTMLElement>(selector),
  ]
  const nameOf = (element: HTMLElement) =>
    element.getAttribute("aria-label") ?? element.textContent?.trim() ?? ""
  const button = (name: string) =>
    all("button").find((element) => nameOf(element) === name) as
      HTMLButtonElement | undefined
  return {
    render: async (node: ReactNode) => {
      act(() => root.render(node))
      await settle()
    },
    box: () => container,
    text: () => container.textContent ?? "",
    all,
    button,
    link: (name: string) =>
      all("a").find((element) => nameOf(element) === name),
    region: (name: string) =>
      container.querySelector(`[data-region="${name}"]`)?.textContent,
    alert: () => container.querySelector('[role="alert"]')?.textContent,
    press: async (name: string) => {
      const element = button(name)
      expect(element, `no button "${name}"`).toBeDefined()
      act(() => element?.click())
      await settle()
    },
    /** Types into a field by its label. */
    type: (label: string, value: string) => {
      const field = all("label").find(
        (element) => element.textContent === label
      ) as HTMLLabelElement | undefined
      const input = container.querySelector<HTMLInputElement>(
        `[id="${field?.htmlFor ?? ""}"]`
      )
      expect(input, `no field "${label}"`).not.toBeNull()
      act(() => {
        // Past React's own setter on the element, as typing goes, so React sees a change.
        if (input !== null)
          Reflect.set(HTMLInputElement.prototype, "value", value, input)
        input?.dispatchEvent(new Event("input", { bubbles: true }))
      })
      return input
    },
    /** Waits in real time for work the page does outside its own timers, such as hashing. */
    until: async (condition: () => boolean, failure: string) => {
      const deadline = performance.now() + DEADLINE_MS
      while (!condition()) {
        if (performance.now() > deadline) throw new Error(failure)
        await act(() => new Promise<void>((resolve) => realTimeout(resolve, 5)))
      }
    },
    /** Lets fake time pass a second at a time, so each round is drawn before the next one. */
    pass: async (ms: number) => {
      for (let left = ms; left > 0; left -= 1_000)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(Math.min(left, 1_000))
        })
      await settle()
    },
  }
}
