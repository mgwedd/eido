// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { AskView } from "../components/ask-view"
import { ReachabilityProvider } from "../components/reachability"
import { clearUserCaches } from "../lib/clear-user-caches"
import { readTextDraft, saveTextDraft } from "../lib/text-draft"
import { askedWith, withAskThreads } from "./ask-threads-stub"
import { chatReply } from "./fixtures/ask"
import {
  archivedListed,
  listOf,
  mainListed,
  storedConversation,
} from "./fixtures/ask-threads"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

vi.mock("../components/things", () => import("./fake-things"))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const TYPED = "Tell Sam I am late"
const PREPARED = "Find the roof invoice"
const BOTH = `${TYPED}\n${PREPARED}`

let container: HTMLElement
let root: Root
/** The questions core got, each with how it is answered or lost. */
let asked: {
  question: object
  answer: () => void
  drop: () => void
}[]
let webAnswers: boolean

beforeEach(() => {
  window.history.replaceState(null, "", "/")
  asked = []
  webAnswers = true
  vi.stubGlobal(
    "fetch",
    withAskThreads(
      (input, init) => {
        if (input === "/healthz")
          return Promise.resolve(
            new Response(null, { status: webAnswers ? 200 : 503 })
          )
        if (input !== "/api/core/ask")
          return Promise.resolve(new Response(null, { status: 404 }))
        return new Promise((resolve, reject) => {
          asked.push({
            question: askedWith(init),
            answer: () => resolve(Response.json(chatReply)),
            drop: () => reject(new TypeError("Load failed")),
          })
        })
      },
      {
        list: listOf(mainListed, archivedListed),
        conversations: {
          "conv-old": storedConversation("conv-old", [
            ["user", "When does the lease end?"],
          ]),
        },
      }
    )
  )
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  clearUserCaches()
  vi.unstubAllGlobals()
})

const settle = (action: () => void = () => undefined) =>
  act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
const open = () =>
  settle(() =>
    root.render(
      <ReachabilityProvider>
        <AskView />
      </ReachabilityProvider>
    )
  )
function box(): HTMLTextAreaElement {
  const found = container.querySelector<HTMLTextAreaElement>("#ask-question")
  if (!found) throw new Error("Question box missing")
  return found
}
const type = (field: HTMLElement, text: string) =>
  settle(() => {
    const init = { bubbles: true, inputType: "insertText" }
    field.dispatchEvent(new InputEvent("beforeinput", init))
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(field) as object,
      "value"
    )?.set?.call(field, text)
    field.dispatchEvent(new InputEvent("input", init))
  })
const send = () => settle(() => box().form?.requestSubmit())
const press = (name: string) =>
  settle(() => {
    const button = [...container.querySelectorAll("button")].find(
      ({ textContent }) => textContent === name
    )
    if (!button) throw new Error(`Button missing: ${name}`)
    button.click()
  })
/** The "Ask eido" row of Everything. */
async function askEido(question: string) {
  await press("Everything⌘K")
  const find = document.querySelector<HTMLInputElement>('[role="combobox"]')
  if (!find) throw new Error("Everything is not open")
  await type(find, question)
  await settle(() =>
    document.querySelector<HTMLElement>("#everything-ask")?.click()
  )
}
/** A question that failed and is asked again, with other words typed meanwhile. */
async function busyWithWordsTyped() {
  await open()
  await type(box(), "I like tea")
  await send()
  await settle(() => asked[0]?.drop())
  await type(box(), TYPED)
  await press("Ask again")
}

test("while eido is busy, a prepared question goes under what was typed and is sent with it", async () => {
  await busyWithWordsTyped()
  await askEido(PREPARED)
  expect(box().value).toBe(BOTH)
  await askEido(PREPARED)
  expect(box().value).toBe(BOTH)
  await settle(() => asked[1]?.answer())
  await send()
  expect(asked.map(({ question }) => question)).toEqual([
    { question: "I like tea", typed: true },
    { question: "I like tea", typed: true },
    { question: BOTH },
  ])
})

test("offline, a prepared question goes under what was typed", async () => {
  await open()
  await type(box(), TYPED)
  webAnswers = false
  await settle(() => window.dispatchEvent(new Event("offline")))
  expect(box().disabled).toBe(true)
  await askEido(PREPARED)
  expect(box().value).toBe(BOTH)
  expect(asked).toEqual([])
})

test(
  "in an archived chat both wait in the box, also back in the main chat",
  async () => {
    window.history.replaceState(null, "", "/?thread=conv-old")
    saveTextDraft("ask", { text: TYPED, typed: true })
    await open()
    await waitUntil(() => box().disabled, "the archived chat never opened")
    await askEido(PREPARED)
    expect(box().value).toBe(BOTH)
    await press("Main chat")
    expect(box().disabled).toBe(false)
    expect(box().value).toBe(BOTH)
    expect(asked).toEqual([])
  },
  WAITING_TEST_TIMEOUT_MS
)

test("an empty box takes the prepared question alone", async () => {
  await open()
  await type(box(), "I like tea")
  await send()
  await askEido(PREPARED)
  expect(box().value).toBe(PREPARED)
})

test("Stop puts the question above what waits in the box, and its late answer takes only the question", async () => {
  await busyWithWordsTyped()
  await press("Stop")
  expect(box().value).toBe(`I like tea\n${TYPED}`)
  await settle(() => asked[1]?.answer())
  expect(box().value).toBe(TYPED)
})

test("a dropped connection keeps what waits in the box for a reload too", async () => {
  await busyWithWordsTyped()
  await settle(() => asked[1]?.drop())
  expect(readTextDraft("ask").text).toBe(`I like tea\n${TYPED}`)
  expect(box().value).toBe(TYPED)
})
