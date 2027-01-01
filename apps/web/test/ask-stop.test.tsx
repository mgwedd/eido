// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { AskView } from "../components/ask-view"
import { clearUserCaches } from "../lib/clear-user-caches"
import { askedWith, withAskThreads } from "./ask-threads-stub"
import { answered, settingsAnswered, toolsInForce } from "./fixtures/ask"
import { listOf, rentalListed } from "./fixtures/ask-threads"
import { ambiguousReply, proposedOne } from "./fixtures/proposals"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("../components/things", () => import("./fake-things"))

type Asked = {
  question: string
  signal: AbortSignal | null | undefined
  answer: (body: object) => void
}

let container: HTMLElement
let root: Root
let mounted: boolean
/** Every question sent, in order; each waits until the test answers it. */
let asked: Asked[]
/** How many next steps were sent. */
let proposed: number
/** Ends the change under way as refused; undefined until one was sent. */
let refuse: (() => void) | undefined

beforeEach(async () => {
  asked = []
  proposed = 0
  refuse = undefined
  const fetcher: typeof fetch = (input, init) => {
    if (input === "/api/core/ask/stop")
      return Promise.resolve(new Response(null, { status: 204 }))
    if (input === "/api/core/intents") {
      proposed += 1
      return Promise.resolve(
        Response.json({ id: "int_1", tier: "approval", state: "pending" })
      )
    }
    if (input === "/api/gate/permissions/tools")
      return Promise.resolve(Response.json(toolsInForce))
    if (input === "/api/gate/control/narrow")
      return new Promise((resolve) => {
        refuse = () => resolve(new Response(null, { status: 500 }))
      })
    if (input !== "/api/core/ask")
      return Promise.resolve(Response.json({ signals: [] }))
    const body = askedWith(init)
    return new Promise<Response>((resolve, reject) => {
      const signal = init?.signal
      signal?.addEventListener("abort", () => reject(new TypeError("aborted")))
      asked.push({
        question: "question" in body ? String(body.question) : "",
        signal,
        answer: (reply) => resolve(Response.json(reply)),
      })
    })
  }
  vi.stubGlobal(
    "fetch",
    withAskThreads(fetcher, { list: listOf(rentalListed) })
  )
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  mounted = true
  await settle(() => root.render(<AskView />))
})
afterEach(() => {
  if (mounted) act(() => root.unmount())
  container.remove()
  clearUserCaches()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const settle = (action: () => void) =>
  act(async () => {
    action()
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
  })
const box = () => {
  const found = container.querySelector<HTMLTextAreaElement>("#ask-question")
  if (!found) throw new Error("Question box missing")
  return found
}
const buttons = (label: string) =>
  [...container.querySelectorAll("button")].filter(
    (button) => button.textContent === label
  )
const press = (label: string) => {
  const [button] = buttons(label)
  if (!button) throw new Error(`Button missing: ${label}`)
  return settle(() => button.click())
}
const send = async (question: string) => {
  await settle(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set?.call(box(), question)
    box().dispatchEvent(new Event("input", { bubbles: true }))
  })
  await settle(() =>
    box().form?.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true })
    )
  )
}
const answer = (question: string, reply: object) => {
  const sent = asked.find((one) => one.question === question)
  if (!sent) throw new Error(`Never asked: ${question}`)
  return settle(() => sent.answer(reply))
}
const questions = () =>
  [...container.querySelectorAll('[aria-label="Your question"]')].map(
    (bubble) => bubble.textContent
  )
const cards = (kind: string) =>
  container.querySelectorAll(`[data-thing="${kind}"]`).length

const gotThrough = {
  ...answered,
  route: "propose",
  followUps: [],
  citations: [],
  proposalResult: proposedOne,
}

describe("several questions stopped in a row", () => {
  test("each that got through is told in the order they were asked, and the one running stays", async () => {
    await send("Buy paper")
    await press("Stop")
    await send("Buy ink")
    await press("Stop")
    await send("When does the lease end?")
    await answer("Buy ink", gotThrough)
    await answer("Buy paper", gotThrough)
    expect(questions()).toEqual([
      "Buy paper",
      "Buy ink",
      "When does the lease end?",
    ])
    expect(buttons("Stop")).toHaveLength(1)
    expect(box().readOnly).toBe(true)
    await answer("When does the lease end?", answered)
    expect(buttons("Archive matching emails")).toHaveLength(1)
    expect(box().readOnly).toBe(false)
  })

  test("the last one's words are in the box, and only its own answer takes them away", async () => {
    await send("Buy paper")
    await press("Stop")
    await send("Buy ink")
    await press("Stop")
    await answer("Buy paper", gotThrough)
    expect(box().value).toBe("Buy ink")
    await answer("Buy ink", gotThrough)
    expect(box().value).toBe("")
  })

  test("nobody waits for them any longer than a minute", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const before = vi.getTimerCount()
    await send("Buy paper")
    await press("Stop")
    await send("Buy ink")
    await press("Stop")
    await answer("Buy ink", gotThrough)
    await settle(() => vi.advanceTimersByTime(59_999))
    expect(asked.map(({ signal }) => signal?.aborted)).toEqual([false, false])
    await settle(() => vi.advanceTimersByTime(1))
    // The one that was answered is over, and its clock with it.
    expect(asked.map(({ signal }) => signal?.aborted)).toEqual([true, false])
    expect(questions()).toEqual(["Buy ink"])
    expect(vi.getTimerCount()).toBe(before)
  })
})

describe("the answer of a stopped question that comes late", () => {
  test("goes above an answer given since, whose next steps stay as they are", async () => {
    await send("Buy paper")
    await press("Stop")
    await send("Find the invoice")
    await answer("Find the invoice", answered)
    await press("Archive matching emails")
    expect(container.textContent).toContain("Proposed")
    await answer("Buy paper", gotThrough)
    expect(questions()).toEqual(["Buy paper", "Find the invoice"])
    // Proposed once: not offered again, and not lost under the late answer.
    expect(buttons("Archive matching emails")).toHaveLength(0)
    expect(container.textContent).toContain("Proposed")
  })

  test("a change refused whole does not put its words back in the box", async () => {
    await send("Email Sam")
    await press("Stop")
    await answer("Email Sam", { ...gotThrough, proposalResult: ambiguousReply })
    expect(box().value).toBe("")
  })
})

test("a next step already taken is not offered again after a stopped question", async () => {
  await send("Find the invoice")
  await answer("Find the invoice", answered)
  await press("Archive matching emails")
  expect(proposed).toBe(1)
  await send("Buy paper")
  await press("Stop")
  expect(buttons("Archive matching emails")).toHaveLength(0)
  expect(container.textContent).toContain("Proposed")
})

/** Any link in the chat goes through the chat itself. */
const goTo = (address: string) =>
  settle(() => {
    const link = document.createElement("a")
    link.href = address
    container.querySelector("main")?.append(link)
    link.click()
    link.remove()
  })

test(
  "a signature that ends in another conversation lets no second question through",
  async () => {
    await send("Turn settings_read off")
    await answer("Turn settings_read off", settingsAnswered)
    // The card offers it once it has read the setting in force.
    await waitUntil(() => buttons("Turn off").length > 0, "nothing was offered")
    await press("Turn off")
    await waitUntil(() => refuse !== undefined, "the change was never sent")
    await goTo("/?thread=conv-rental")
    await send("What did the roofer charge?")
    await settle(() => refuse?.())
    await send("And the plumber?")
    expect(asked.map(({ question }) => question)).toEqual([
      "Turn settings_read off",
      "What did the roofer charge?",
    ])
  },
  WAITING_TEST_TIMEOUT_MS
)

test("another conversation hears nothing of what was stopped before", async () => {
  await send("Buy paper")
  await press("Stop")
  await send("Buy ink")
  await press("Stop")
  await goTo("/?thread=conv-rental")
  expect(box().closest("footer")?.textContent).toContain("Main chat")
  expect(asked.map(({ signal }) => signal?.aborted)).toEqual([true, true])
  await answer("Buy paper", gotThrough)
  expect(questions()).toEqual([])
  expect(cards("waiting")).toBe(0)
  await send("What did the roofer charge?")
  expect(buttons("Stop")).toHaveLength(1)
})

test("leaving the chat ends the wait and its clocks", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  await send("Buy paper")
  await press("Stop")
  await send("Buy ink")
  await press("Stop")
  const errors = vi.spyOn(console, "error")
  await settle(() => root.unmount())
  mounted = false
  expect(asked.map(({ signal }) => signal?.aborted)).toEqual([true, true])
  expect(vi.getTimerCount()).toBe(0)
  await answer("Buy paper", gotThrough)
  expect(errors).not.toHaveBeenCalled()
})

test("Stop gives the keyboard to the box, where the question is again, and a held key does not send it", async () => {
  await send("Buy paper")
  const [stop] = buttons("Stop")
  stop?.focus()
  await press("Stop")
  expect(document.activeElement).toBe(box())
  expect(box().value).toBe("Buy paper")
  const enter = (repeat: boolean) =>
    settle(() =>
      box().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          repeat,
          bubbles: true,
          cancelable: true,
        })
      )
    )
  await enter(true)
  expect(asked).toHaveLength(1)
  await enter(false)
  expect(asked).toHaveLength(2)
})
