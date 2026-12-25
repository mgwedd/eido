// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { AskView } from "../components/ask-view"
import { clearUserCaches } from "../lib/clear-user-caches"
import { readTextDraft, saveTextDraft } from "../lib/text-draft"
import { askedWith, withAskThreads } from "./ask-threads-stub"
import { chatReply } from "./fixtures/ask"
import { ambiguousReply } from "./fixtures/proposals"

vi.mock("../components/things", () => import("./fake-things"))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
/** What each question to core said, in order. */
let asked: object[]
/** How core answers the next questions; a plain reply when nothing is left. */
let replies: (() => Promise<Response>)[]

beforeEach(async () => {
  window.history.replaceState(null, "", "/")
  asked = []
  replies = []
  vi.stubGlobal(
    "fetch",
    withAskThreads((input, init) => {
      if (input !== "/api/core/ask")
        return Promise.resolve(new Response(null, { status: 404 }))
      asked.push(askedWith(init))
      return replies.shift()?.() ?? Promise.resolve(Response.json(chatReply))
    })
  )
  container = document.createElement("div")
  document.body.append(container)
  await open()
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  clearUserCaches()
  vi.unstubAllGlobals()
})

const settle = (action: () => void) =>
  act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
function open() {
  root = createRoot(container)
  return settle(() => root.render(<AskView />))
}
function box(): HTMLTextAreaElement {
  const found = container.querySelector<HTMLTextAreaElement>("#ask-question")
  if (!found) throw new Error("Question box missing")
  return found
}
/** Writes past React, as the browser and a script do. */
const write = (field: HTMLElement, text: string) =>
  Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(field) as object,
    "value"
  )?.set?.call(field, text)
/** One edit of the owner's, with the two events a browser sends for it. */
const edit = (inputType: string, text: string, isComposing = false) =>
  settle(() => {
    const init = { bubbles: true, inputType, isComposing }
    box().dispatchEvent(new InputEvent("beforeinput", init))
    write(box(), text)
    box().dispatchEvent(new InputEvent("input", init))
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
const TEA = { question: "I like tea" }
const TYPED_TEA = { ...TEA, typed: true }

test("a question typed key by key says so", async () => {
  await edit("insertText", "I like teas")
  await edit("deleteContentBackward", "I like tea")
  await send()
  expect(asked).toEqual([TYPED_TEA])
})

test("a composed question is typed", async () => {
  await edit("insertCompositionText", "I like te", true)
  await edit("insertCompositionText", "I like tea", true)
  await send()
  expect(asked).toEqual([TYPED_TEA])
})

test.each(["insertFromPaste", "insertFromDrop"])(
  "%s is not typed, also with words typed around it",
  async (inputType) => {
    await edit(inputType, "like tea")
    await edit("insertText", "I like tea")
    await send()
    expect(asked).toEqual([TEA])
  }
)

test("a paste that was cleared leaves nothing on what is typed next, until an undo", async () => {
  await edit("insertFromPaste", "The box is locked")
  await edit("deleteByCut", "")
  await edit("insertText", "I like tea")
  await send()
  await edit("insertText", "I")
  await edit("historyUndo", "I like tea")
  await send()
  expect(asked).toEqual([TYPED_TEA, TEA])
})

test("words a script wrote are not typed, whether it says so or not", async () => {
  await settle(() => {
    write(box(), "I like tea")
    box().dispatchEvent(new Event("input", { bubbles: true }))
  })
  await send()
  write(box(), "I like te")
  await edit("insertText", "I like tea")
  await send()
  expect(asked).toEqual([TEA, TEA])
})

test("the question the chat asks by itself is not typed, though the request before it was", async () => {
  replies = [
    () =>
      Promise.resolve(
        Response.json({
          ...chatReply,
          route: "propose",
          proposalResult: ambiguousReply,
        })
      ),
  ]
  await edit("insertText", "Email Sam")
  await send()
  expect(asked).toEqual([
    { question: "Email Sam", typed: true },
    {
      question: expect.stringContaining(
        "The gate refused email.send"
      ) as string,
    },
  ])
})

test("a shortcut asks nothing, and asking from Everything is not typed into the box", async () => {
  await press("My day")
  expect(asked).toEqual([])
  await press("Everything⌘K")
  const find = document.querySelector<HTMLInputElement>('[role="combobox"]')
  if (!find) throw new Error("Everything is not open")
  await settle(() => {
    write(find, "I like tea")
    find.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "insertText" })
    )
  })
  await settle(() =>
    document.querySelector<HTMLElement>("#everything-ask")?.click()
  )
  expect(asked).toEqual([TEA])
})

test.each([
  ["insertText", TYPED_TEA],
  ["insertFromPaste", TEA],
])(
  "a draft made by %s is as typed after coming back as it was",
  async (inputType, sent) => {
    await edit(inputType, "I like tea")
    act(() => root.unmount())
    await open()
    expect(box().value).toBe("I like tea")
    await send()
    expect(asked).toEqual([sent])
  }
)

test.each([
  ["insertText", TYPED_TEA],
  ["insertFromPaste", TEA],
])("a question made by %s keeps that when asked again", async (type, sent) => {
  replies = [
    () => Promise.resolve(new Response(null, { status: 502 })),
    () => Promise.reject(new TypeError("Load failed")),
  ]
  await edit(type, "I like tea")
  await send()
  // What is in the box meanwhile is another matter.
  await edit(type === "insertText" ? "insertFromPaste" : "insertText", "Hi")
  await press("Retry")
  expect(readTextDraft("ask").typed).toBe(type === "insertText")
  await press("Ask again")
  expect(asked).toEqual([sent, sent, sent])
  expect(box().value).toBe("Hi")
})

test.each([
  ["insertText", TYPED_TEA],
  ["insertFromPaste", TEA],
])(
  "a question made by %s and stopped is back in the box as it was",
  async (inputType, sent) => {
    replies = [() => new Promise<Response>(() => {})]
    await edit(inputType, "I like tea")
    await send()
    await press("Cancel")
    expect(box().value).toBe("I like tea")
    await send()
    expect(asked).toEqual([sent, sent])
  }
)

test("typing on in a draft that was not typed does not make it typed", async () => {
  act(() => root.unmount())
  saveTextDraft("ask", { text: "I like te", typed: false })
  await open()
  await edit("insertText", "I like tea")
  await send()
  expect(asked).toEqual([TEA])
})
