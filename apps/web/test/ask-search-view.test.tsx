// @vitest-environment happy-dom
import { act, type ComponentProps } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { AskSearchView } from "../components/ask-search"
import {
  conversation,
  digestHit,
  hostileHit,
  turnHit,
} from "./fixtures/ask-search"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
const scrollIntoView = vi.fn()
const searchCalls = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls
    .map((call) => String(call[0]))
    .filter((url) => url.includes("/conversations/search"))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  Element.prototype.scrollIntoView = scrollIntoView
  scrollIntoView.mockClear()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

type Routes = {
  search?: () => Response
  conversation?: () => Response
}
function stubApi(routes: Routes = {}) {
  const fetchMock = vi.fn((input: unknown) => {
    const url = String(input)
    if (url.includes("/conversations/search"))
      return Promise.resolve(
        routes.search?.() ??
          Response.json({ hits: [turnHit, digestHit, hostileHit] })
      )
    if (url.includes("/conversations/"))
      return Promise.resolve(
        routes.conversation?.() ?? Response.json(conversation)
      )
    return Promise.reject(new Error(`unexpected ${url}`))
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}
async function flush(action: () => void) {
  await act(async () => {
    action()
    await vi.advanceTimersByTimeAsync(0)
  })
}
const newQuestion = vi.fn()
async function mount(
  opened: Pick<
    ComponentProps<typeof AskSearchView>,
    "search" | "conversation" | "turn" | "onOpenAlone"
  > = {}
) {
  await flush(() =>
    root.render(
      <AskSearchView {...opened} onNewQuestion={newQuestion}>
        <p>the conversations</p>
      </AskSearchView>
    )
  )
}
async function type(input: HTMLInputElement, value: string) {
  await flush(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set?.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
async function debounce() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250)
  })
}
function button(text: string) {
  const found = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === text || b.getAttribute("aria-label") === text
  )
  if (!found) throw new Error(`Button missing: ${text}`)
  return found
}
function searchInput() {
  const input = container.querySelector<HTMLInputElement>(
    'input[type="search"]'
  )
  if (!input) throw new Error("Search input missing")
  return input
}
async function openSearchAndType(query: string) {
  await type(searchInput(), query)
  await debounce()
}

test("until something is searched for, what the card lists shows and the filter does not", async () => {
  stubApi()
  await mount()
  expect(container.textContent).toContain("the conversations")
  expect(button("Messages").closest(".hidden")).not.toBeNull()
  await openSearchAndType("roof")
  expect(container.textContent).not.toContain("the conversations")
  expect(button("Messages").closest(".hidden")).toBeNull()
})

test("typing searches after 250 ms with at least 2 characters", async () => {
  const fetchMock = stubApi()
  await mount()
  await type(searchInput(), "r")
  await debounce()
  expect(searchCalls(fetchMock)).toEqual([])
  await type(searchInput(), "roof")
  await act(async () => {
    await vi.advanceTimersByTimeAsync(249)
  })
  expect(searchCalls(fetchMock)).toEqual([])
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1)
  })
  expect(searchCalls(fetchMock)).toEqual([
    "/api/core/conversations/search?q=roof&limit=20&kind=any",
  ])
})

test("results show a kind badge and the snippet with matches in mark; hostile markup stays text", async () => {
  stubApi()
  await mount()
  await openSearchAndType("roof")
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "3 matches"
  )
  const rows = [...container.querySelectorAll("ul button")]
  expect(rows.map((row) => row.firstElementChild?.textContent)).toEqual([
    "Message",
    "Summary",
    "Message",
  ])
  expect(
    [...(rows[0]?.querySelectorAll("mark") ?? [])].map((m) => m.textContent)
  ).toEqual(["roof"])
  expect(rows[2]?.textContent).toContain("<img src=x onerror=alert(1)>")
  expect(container.querySelector("img")).toBeNull()
})

test("the kind filter narrows the same query: All, Messages, Summaries map to any, raw, digest", async () => {
  const fetchMock = stubApi()
  await mount()
  await openSearchAndType("roof")
  await flush(() => button("Messages").click())
  await flush(() => button("Summaries").click())
  expect(searchCalls(fetchMock)).toEqual([
    "/api/core/conversations/search?q=roof&limit=20&kind=any",
    "/api/core/conversations/search?q=roof&limit=20&kind=raw",
    "/api/core/conversations/search?q=roof&limit=20&kind=digest",
  ])
  expect(searchInput().value).toBe("roof")
})

test("no hits says so and Clear empties the field", async () => {
  stubApi({ search: () => Response.json({ hits: [] }) })
  await mount()
  await openSearchAndType("zebra")
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "No chats about “zebra”."
  )
  await flush(() => button("Clear").click())
  expect(searchInput().value).toBe("")
})

test("a failed search shows the error and Retry searches again", async () => {
  let failing = true
  const fetchMock = stubApi({
    search: () =>
      failing
        ? new Response("{}", { status: 500 })
        : Response.json({ hits: [turnHit] }),
  })
  await mount()
  await openSearchAndType("roof")
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Search is not answering. Check the Mac.Retry"
  )
  failing = false
  await flush(() => button("Retry").click())
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "1 match"
  )
  expect(searchCalls(fetchMock)).toHaveLength(2)
})

test("opening a turn hit loads the conversation and outlines and scrolls to that turn", async () => {
  const fetchMock = stubApi()
  await mount()
  await openSearchAndType("roof")
  const first = container.querySelector<HTMLButtonElement>("ul button")
  if (!first) throw new Error("no result")
  await flush(() => first.click())
  expect(fetchMock.mock.calls.map((c) => String(c[0]))).toContain(
    "/api/core/conversations/conv-1"
  )
  const viewer = container.querySelector('[aria-label="Conversation"]')
  expect(viewer?.querySelector("h3")?.textContent).toBe("Oct 28, 2030")
  expect(viewer?.textContent).toContain("3 messages")
  const target = viewer?.querySelector('[data-target="true"]')
  expect(target?.getAttribute("data-turn-id")).toBe("turn-3")
  expect(viewer?.querySelectorAll('[data-target="true"]')).toHaveLength(1)
  expect(scrollIntoView).toHaveBeenCalledOnce()
  expect(viewer?.textContent).toContain("Summary of 2 messages")
  expect(viewer?.textContent).toContain("M1")
  const labels = [...(viewer?.querySelectorAll("button") ?? [])].map(
    (b) => b.textContent
  )
  expect(labels).not.toContain("Send to queue")
  expect(first.getAttribute("aria-current")).toBe("true")
})

test("a digest hit opens at the digest", async () => {
  stubApi()
  await mount()
  await openSearchAndType("roof")
  const second = container.querySelectorAll<HTMLButtonElement>("ul button")[1]
  if (!second) throw new Error("no result")
  await flush(() => second.click())
  const target = container.querySelector('[data-target="true"]')
  expect(target?.textContent).toContain("Summary of 2 messages")
})

test("a missing conversation says it is no longer stored", async () => {
  stubApi({ conversation: () => new Response("{}", { status: 404 }) })
  await mount()
  await openSearchAndType("roof")
  const first = container.querySelector<HTMLButtonElement>("ul button")
  if (!first) throw new Error("no result")
  await flush(() => first.click())
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "This chat is no longer kept.Back"
  )
})

test("Esc clears the field, and one in an empty field is left to the card", async () => {
  stubApi()
  await mount()
  await openSearchAndType("roof")
  const press = async () => {
    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    await flush(() => searchInput().dispatchEvent(event))
    return event.defaultPrevented
  }
  expect(await press()).toBe(true)
  expect(searchInput().value).toBe("")
  expect(await press()).toBe(false)
})

test("Ask a new question hands over to the question box", async () => {
  stubApi()
  await mount({ conversation: "conv-1" })
  await flush(() => button("Ask a new question").click())
  expect(newQuestion).toHaveBeenCalledOnce()
})

test("Back from a conversation returns to the results", async () => {
  stubApi()
  await mount()
  await openSearchAndType("roof")
  const first = container.querySelector<HTMLButtonElement>("ul button")
  if (!first) throw new Error("no result")
  await flush(() => first.click())
  expect(container.querySelector('[aria-label="Conversation"]')).not.toBeNull()
  await flush(() => button("Back").click())
  expect(container.querySelector('[aria-label="Conversation"]')).toBeNull()
  expect(searchInput().value).toBe("roof")
  expect(container.querySelectorAll("ul button")).toHaveLength(3)
})

test("where the results have no room beside it, a conversation opens by itself", async () => {
  stubApi()
  const onOpenAlone = vi.fn()
  await mount({ onOpenAlone })
  const width = vi.spyOn(
    container.firstElementChild as Element,
    "clientWidth",
    "get"
  )
  width.mockReturnValue(895)
  await openSearchAndType("roof")
  const hit = () =>
    flush(() => container.querySelector<HTMLElement>("li button")?.click())
  await hit()
  expect(onOpenAlone).toHaveBeenCalledExactlyOnceWith({
    search: "roof",
    conversation: turnHit.conversationId,
    turn: turnHit.turnId,
  })
  expect(container.querySelector('[aria-label="Conversation"]')).toBeNull()
  width.mockReturnValue(896)
  await hit()
  expect(onOpenAlone).toHaveBeenCalledOnce()
  expect(container.querySelector('[aria-label="Conversation"]')).not.toBeNull()
})

test("a search it is opened with runs at once", async () => {
  const fetchMock = stubApi()
  await mount({ search: "roof" })
  expect(searchInput().value).toBe("roof")
  expect(searchCalls(fetchMock)).toEqual([
    "/api/core/conversations/search?q=roof&limit=20&kind=any",
  ])
})

test("a conversation it is opened with shows at its turn", async () => {
  stubApi()
  await mount({ conversation: "conv-1", turn: "turn-3" })
  expect(
    container
      .querySelector('[data-target="true"]')
      ?.getAttribute("data-turn-id")
  ).toBe("turn-3")
})
