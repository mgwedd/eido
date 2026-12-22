// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { AskView } from "../components/ask-view"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"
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
import { withAskThreads } from "./ask-threads-stub"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
beforeEach(() => {
  window.history.replaceState(null, "", "/ask")
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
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
  const found = container.querySelector('aside[aria-label="Threads"]')
  if (!found) throw new Error("Thread rail missing")
  return found
}
function railButton(name: string): HTMLButtonElement {
  const found = [...rail().querySelectorAll("button")].find((button) =>
    button.textContent?.startsWith(name)
  )
  if (!found) throw new Error(`Rail thread missing: ${name}`)
  return found
}
const questionBox = () => {
  const found = container.querySelector<HTMLTextAreaElement>("#ask-question")
  if (!found) throw new Error("Question input missing")
  return found
}
const sendButton = () => {
  const found = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Send question"]'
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
    () => container.querySelector('aside[aria-label="Threads"] li') !== null,
    "the thread rail never rendered"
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
  asks.mock.calls.map((call): unknown =>
    JSON.parse(typeof call[1]?.body === "string" ? call[1].body : "null")
  )

test(
  "the rail lists Main first and each thread with its reach, and Main is the open one",
  async () => {
    stubAsk()
    await mount()
    const rows = [...rail().querySelectorAll("li button")]
    expect(
      rows.map((row) => row.firstElementChild?.firstElementChild?.textContent)
    ).toEqual(["Main thread", "Rental taxes", "Old lease"])
    expect(railButton("Main thread").textContent).toContain("All documents")
    expect(railButton("Rental taxes").textContent).toContain("14 documents")
    expect(railButton("Old lease").textContent).toContain("1 document")
    expect(railButton("Old lease").textContent).toContain("Archived")
    expect(railButton("Rental taxes").textContent).not.toContain("Archived")
    expect(railButton("Main thread").getAttribute("aria-current")).toBe("true")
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
    expect(railButton("Rental taxes").getAttribute("aria-current")).toBe("true")
    expect(railButton("Main thread").hasAttribute("aria-current")).toBe(false)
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
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "the phone thread bar switches threads",
  async () => {
    stubAsk()
    await mount()
    const trigger = container.querySelector<HTMLElement>(
      '[aria-label="Switch thread"]'
    )
    if (!trigger) throw new Error("Thread bar missing")
    expect(trigger.textContent).toContain("Main thread")
    await act(async () => {
      trigger.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    const option = [
      ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((candidate) => candidate.textContent?.includes("Rental taxes"))
    if (!option) throw new Error("Rental taxes option missing")
    await act(async () => {
      option.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitUntil(
      () => text().includes("The roofer charged 3,250."),
      "the thread never opened"
    )
    expect(trigger.textContent).toContain("Rental taxes")
    expect(railButton("Rental taxes").getAttribute("aria-current")).toBe("true")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "an archived thread is read-only: its turns show, and nothing can be sent",
  async () => {
    const asks = stubAsk()
    await mount()
    await openThread("Old lease", "The lease ended in March.")
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "This thread is archived and read-only."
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
    window.history.replaceState(null, "", "/ask?thread=conv-rental")
    stubAsk()
    await act(async () => {
      root.render(<AskView />)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitUntil(
      () => text().includes("The roofer charged 3,250."),
      "the requested thread never opened"
    )
    expect(railButton("Rental taxes").getAttribute("aria-current")).toBe("true")
    expect(text()).toContain("Searching Rental taxes · 14 documents")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "?thread= naming an unknown thread falls back to Main",
  async () => {
    window.history.replaceState(null, "", "/ask?thread=conv-gone")
    stubAsk()
    await mount()
    await settle()
    expect(railButton("Main thread").getAttribute("aria-current")).toBe("true")
    expect(text()).not.toContain("Searching")
    expect(text()).toContain("Ask about your mail, calendar and files.")
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "?thread= naming an archived thread opens it read-only",
  async () => {
    window.history.replaceState(null, "", "/ask?thread=conv-old")
    stubAsk()
    await act(async () => {
      root.render(<AskView />)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitUntil(
      () => text().includes("The lease ended in March."),
      "the archived thread never opened"
    )
    expect(text()).toContain("This thread is archived and read-only.")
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
      () => text().includes("Couldn't load this conversation. Try again."),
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
      asked(url, init?.body)
      return Promise.resolve(Response.json(answered))
    })
    await mount()
    expect(
      [...rail().querySelectorAll("li button")].map((row) =>
        row.textContent?.startsWith("Main thread")
      )
    ).toEqual([true])
    await ask("Find invoice")
    expect(asked).toHaveBeenCalledWith(
      "/api/core/ask",
      '{"question":"Find invoice"}'
    )
  },
  WAITING_TEST_TIMEOUT_MS
)

test(
  "a search result from a bound thread carries that thread's name, one from Main carries none",
  async () => {
    window.history.replaceState(null, "", "/ask?search=roof")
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
      () => container.querySelectorAll("ul a").length === 2,
      "the results never showed"
    )
    await waitUntil(
      () =>
        container
          .querySelector("ul a")
          ?.textContent?.includes("Rental taxes") === true,
      "the thread chip never showed"
    )
    const rows = [...container.querySelectorAll("ul a")]
    expect(rows[0]?.textContent).toContain("Rental taxes")
    expect(rows[1]?.textContent).not.toContain("Rental taxes")
    expect(rows[1]?.textContent).not.toContain("Main thread")
  },
  WAITING_TEST_TIMEOUT_MS
)
