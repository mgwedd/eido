// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { AskView } from "../components/ask-view"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"
import { clearUserCaches } from "../lib/clear-user-caches"
import { answered } from "./fixtures/ask"
import {
  conversation as searchConversation,
  turnHit,
} from "./fixtures/ask-search"
import {
  archivedListed,
  listOf,
  mainListed,
  noMatchRental,
  rentalListed,
  storedConversation,
} from "./fixtures/ask-threads"
import { askedWith, withAskThreads } from "./ask-threads-stub"

vi.mock("../components/things", async () => ({
  THING_CODE: {
    ...(await import("./fake-things")).THING_CODE,
    chats: () => import("../components/things/chats"),
  },
}))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
beforeEach(() => {
  window.history.replaceState(null, "", "/?open=chats")
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  clearUserCaches()
  vi.unstubAllGlobals()
})

const list = listOf(mainListed, rentalListed, archivedListed)
const rentalHistory = storedConversation("conv-rental", [
  ["user", "What did the roofer charge?"],
  ["assistant", "The roofer charged 3,250."],
])
const oldHistory = storedConversation("conv-old", [
  ["user", "When does the lease end?"],
  ["assistant", "The lease ended in March."],
])
const conversations = {
  "conv-rental": rentalHistory,
  "conv-old": oldHistory,
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  return input.url
}

/** Stubs the thread requests, and answers every question with `reply`. */
function stubAsk(reply: unknown = answered, threadsList = list) {
  const asks = vi.fn<typeof fetch>(() => Promise.resolve(Response.json(reply)))
  vi.stubGlobal(
    "fetch",
    withAskThreads(
      (input, init) =>
        urlOf(input).startsWith("/api/core/mail/")
          ? Promise.resolve(Response.json({ signals: [] }))
          : asks(input, init),
      { list: threadsList, conversations }
    )
  )
  return asks
}

const text = () => container.textContent ?? ""
const rail = () => {
  const found = container.querySelector('ul[aria-label="Chats"]')
  if (!found) throw new Error("Conversation list missing")
  return found
}
function railButton(name: string): HTMLButtonElement {
  const found = [...rail().querySelectorAll("button")].find((button) =>
    button.textContent?.startsWith(name)
  )
  if (!found) throw new Error(`Conversation missing: ${name}`)
  return found
}
function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label
  )
  if (!found) throw new Error(`Button missing: ${label}`)
  return found
}
const questionBox = () => {
  const found = container.querySelector<HTMLTextAreaElement>("#ask-question")
  if (!found) throw new Error("Question input missing")
  return found
}
const sendButton = () => {
  const found = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Send"]'
  )
  if (!found) throw new Error("Send button missing")
  return found
}

async function mount() {
  await act(async () => {
    root.render(<AskView />)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await waitUntil(
    () => container.querySelector('ul[aria-label="Chats"] li') !== null,
    "the conversations never showed"
  )
}
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
async function openThread(name: string, expected: string) {
  await act(async () => {
    railButton(name).click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await waitUntil(
    () => text().includes(expected),
    `${name} never showed ${expected}`
  )
}
async function ask(question: string) {
  const input = questionBox()
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set?.call(input, question)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => {
    container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
const askedBodies = (asks: ReturnType<typeof stubAsk>): unknown[] =>
  asks.mock.calls.map((call) => askedWith(call[1]))

test(
  "the rail lists Main first and each thread with its reach, and Main is the open one",
  async () => {
    stubAsk()
    await mount()
    const rows = [...rail().querySelectorAll("li button")]
    expect(
      rows.map((row) => row.querySelector("span > span")?.textContent)
    ).toEqual(["Main chat", "Rental taxes", "Old lease"])
    expect(railButton("Main chat").textContent).toContain("Oct 20")
    expect(railButton("Rental taxes").textContent).toContain("14 documents")
    expect(railButton("Old lease").textContent).toContain("1 document")
    expect(railButton("Old lease").textContent).toContain("Archived")
    expect(railButton("Rental taxes").textContent).not.toContain("Archived")
    expect(railButton("Main chat").getAttribute("aria-current")).toBe("true")
    expect(railButton("Rental taxes").hasAttribute("aria-current")).toBe(false)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "opening a bound thread shows its stored turns and the collection it searches",
  async () => {
    stubAsk()
    await mount()
    expect(text()).not.toContain("Searching")
    await openThread("Rental taxes", "The roofer charged 3,250.")
    expect(text()).toContain("What did the roofer charge?")
    expect(text()).toContain("Searching Rental taxes · 14 documents")
    expect(text()).not.toContain("Ask about your mail, calendar and files.")
    expect(questionBox().disabled).toBe(false)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a question in a bound thread is sent with its thread, and in Main with none",
  async () => {
    const asks = stubAsk()
    await mount()
    await ask("Find invoice")
    await openThread("Rental taxes", "The roofer charged 3,250.")
    await ask("Find roof invoice")
    expect(askedBodies(asks)).toEqual([
      { question: "Find invoice" },
      { question: "Find roof invoice", conversationId: "conv-rental" },
    ])
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "switching threads drops the earlier thread's session and shows the new thread's own turns",
  async () => {
    stubAsk()
    await mount()
    await ask("Find invoice")
    await waitUntil(() => text().includes("The invoice was paid"), "no answer")
    await openThread("Rental taxes", "The roofer charged 3,250.")
    expect(text()).not.toContain("The invoice was paid")
    expect(text()).not.toContain("Find invoice")
    // The cards of the main chat stay there, and come back with it.
    expect(container.querySelector("[data-thing]")).toBeNull()
    await act(async () => {
      button("Main chat").click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(text()).not.toContain("Searching Rental taxes")
    expect(rail()).toBeDefined()
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "an archived thread is read-only: its turns show, and nothing can be sent",
  async () => {
    const asks = stubAsk()
    await mount()
    await openThread("Old lease", "The lease ended in March.")
    expect(container.querySelector('main [role="status"]')?.textContent).toBe(
      "Archived. You can read this chat, not add to it."
    )
    expect(questionBox().disabled).toBe(true)
    expect(sendButton().disabled).toBe(true)
    expect(asks).not.toHaveBeenCalled()
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a search over a bound thread that finds nothing says so with the thread's name and size",
  async () => {
    stubAsk(noMatchRental)
    await mount()
    await openThread("Rental taxes", "The roofer charged 3,250.")
    await ask("Example Roofing")
    await waitUntil(
      () => text().includes("in Rental taxes (14 documents)"),
      "the scoped sentence never showed"
    )
    expect(text()).toContain(
      'No match found for "Example Roofing" in Rental taxes (14 documents).'
    )
    expect(text()).not.toContain("this collection's 14 documents")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "in Main a search that finds nothing keeps core's own wording",
  async () => {
    stubAsk(noMatchRental)
    await mount()
    await ask("Example Roofing")
    await waitUntil(
      () => text().includes("this collection's 14 documents"),
      "core's sentence never showed"
    )
    expect(text()).not.toContain("in Rental taxes")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "?thread= opens that thread and its turns",
  async () => {
    window.history.replaceState(null, "", "/?thread=conv-rental")
    stubAsk()
    await act(async () => {
      root.render(<AskView />)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitUntil(
      () => text().includes("The roofer charged 3,250."),
      "the requested thread never opened"
    )
    expect(window.location.search).toBe("")
    expect(text()).toContain("Searching Rental taxes · 14 documents")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "?thread= naming an unknown thread falls back to Main",
  async () => {
    window.history.replaceState(null, "", "/?thread=conv-gone")
    stubAsk()
    act(() => root.render(<AskView />))
    await settle()
    await settle()
    expect(text()).not.toContain("Searching")
    expect(text()).toContain("Ask about your mail, calendar and files.")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "?thread= naming an archived thread opens it read-only",
  async () => {
    window.history.replaceState(null, "", "/?thread=conv-old")
    stubAsk()
    await act(async () => {
      root.render(<AskView />)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitUntil(
      () => text().includes("The lease ended in March."),
      "the archived thread never opened"
    )
    expect(text()).toContain("Archived. You can read this chat, not add to it.")
    expect(questionBox().disabled).toBe(true)
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a stored conversation that fails to load shows the error, and Retry loads it",
  async () => {
    let failing = true
    const attempts = vi.fn()
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      const url = urlOf(input)
      if (url.startsWith("/api/core/conversations?limit="))
        return Promise.resolve(Response.json(list))
      if (url === "/api/core/conversations/ask")
        return Promise.resolve(new Response(null, { status: 404 }))
      if (url === "/api/core/conversations/conv-rental") {
        attempts()
        return Promise.resolve(
          failing
            ? new Response(null, { status: 500 })
            : Response.json(rentalHistory)
        )
      }
      return Promise.reject(new Error(`unexpected ${url}`))
    })
    await mount()
    await act(async () => {
      railButton("Rental taxes").click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitUntil(
      () => text().includes("Couldn't load this chat."),
      "the error never showed"
    )
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
    failing = false
    const retry = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry"
    )
    if (!retry) throw new Error("Retry missing")
    await act(async () => {
      retry.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitUntil(
      () => text().includes("The roofer charged 3,250."),
      "the retry never loaded the thread"
    )
    expect(attempts).toHaveBeenCalledTimes(2)
    expect(text()).not.toContain("Couldn't load this conversation")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "when the thread list cannot be loaded only Main is offered, and it still asks",
  async () => {
    const asked = vi.fn()
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input)
      if (url.startsWith("/api/core/conversations?limit="))
        return Promise.resolve(new Response(null, { status: 500 }))
      if (url === "/api/core/conversations/ask")
        return Promise.resolve(new Response(null, { status: 404 }))
      if (url.startsWith("/api/core/mail/"))
        return Promise.resolve(Response.json({ signals: [] }))
      if (url === "/api/gate/passkey/status")
        return Promise.resolve(new Response(null, { status: 404 }))
      asked(url, askedWith(init))
      return Promise.resolve(Response.json(answered))
    })
    await mount()
    expect(
      [...rail().querySelectorAll("li button")].map((row) =>
        row.textContent?.startsWith("Main chat")
      )
    ).toEqual([true])
    await ask("Find invoice")
    expect(asked).toHaveBeenCalledWith("/api/core/ask", {
      question: "Find invoice",
    })
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "Past chats says that the list could not be read, and Retry brings it",
  async () => {
    let failing = true
    stubAsk()
    const answering = globalThis.fetch
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      failing && urlOf(input).startsWith("/api/core/conversations?limit=")
        ? Promise.resolve(new Response(null, { status: 500 }))
        : answering(input, init)
    )
    const problem = () => text().includes("Couldn't load your chats.")
    await mount()
    await waitUntil(problem, "the problem never showed")
    failing = false
    act(() => button("Retry").click())
    expect(problem()).toBe(false)
    expect(rail().parentElement?.textContent).toContain("Loading chats…")
    await waitUntil(
      () => rail().textContent?.includes("Rental taxes") === true,
      "Retry never brought the list"
    )
    expect(text()).not.toContain("Loading chats…")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a search result from a bound thread carries that thread's name, one from Main carries none",
  async () => {
    window.history.replaceState(null, "", "/?open=chats&search=roof")
    vi.stubGlobal(
      "fetch",
      withAskThreads(
        (input) => {
          const url = urlOf(input)
          if (url.includes("/conversations/search"))
            return Promise.resolve(
              Response.json({
                hits: [
                  turnHit,
                  { ...turnHit, conversationId: "ask", turnId: "turn-1" },
                ],
              })
            )
          return Promise.resolve(Response.json(searchConversation))
        },
        {
          list: listOf(mainListed, {
            ...rentalListed,
            id: "conv-1",
          }),
        }
      )
    )
    await act(async () => {
      root.render(<AskView />)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitUntil(
      () =>
        container.querySelectorAll("ul button[type=button].text-left")
          .length === 2,
      "the results never showed"
    )
    await waitUntil(
      () =>
        container
          .querySelector("ul button[type=button].text-left")
          ?.textContent?.includes("Rental taxes") === true,
      "the thread chip never showed"
    )
    const rows = [
      ...container.querySelectorAll("ul button[type=button].text-left"),
    ]
    expect(rows[0]?.textContent).toContain("Rental taxes")
    expect(rows[1]?.textContent).not.toContain("Rental taxes")
    expect(rows[1]?.textContent).not.toContain("Main chat")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a thread made after the chat was opened is found by reading the list again",
  async () => {
    let known = listOf(mainListed)
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      withAskThreads(() => Promise.reject(new Error("unexpected fetch")), {
        list: known,
        conversations,
      })(input, init)
    )
    await mount()
    known = list
    const link = document.createElement("a")
    link.href = "/ask?thread=conv-rental"
    container.querySelector("section")?.append(link)
    await act(async () => {
      link.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitUntil(
      () => text().includes("The roofer charged 3,250."),
      "the new thread never opened"
    )
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "the card lists five, and the rest at full size",
  async () => {
    const many = Array.from({ length: 6 }, (_, index) => ({
      ...rentalListed,
      id: `conv-${String(index)}`,
    }))
    stubAsk(answered, listOf(mainListed, ...many))
    await mount()
    await waitUntil(
      () => rail().querySelectorAll("li").length === 5,
      "the threads never came"
    )
    act(() => button("2 more").click())
    const layer = document.querySelector("[data-full-size]")
    expect(layer?.querySelectorAll("li")).toHaveLength(7)
    expect(layer?.textContent).not.toContain("more")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "Leanings opens in the card, and Back returns to the conversations",
  async () => {
    stubAsk()
    await mount()
    act(() => button("Leanings").click())
    await waitUntil(
      () => container.querySelector("h3")?.textContent === "Leanings",
      "leanings never opened"
    )
    expect(container.querySelector('ul[aria-label="Chats"]')).toBeNull()
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Back"]')
        ?.click()
    )
    await settle()
    expect(rail().textContent).toContain("Rental taxes")
  },
  WAITING_TEST_TIMEOUT_MS
)
