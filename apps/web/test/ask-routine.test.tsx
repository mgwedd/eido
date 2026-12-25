// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { CoreApiAskResponse, CoreApiRoutineDraft } from "@eido/schemas"
import { AskView } from "../components/ask-view"
import { clearUserCaches } from "../lib/clear-user-caches"
import { mainListed, listOf } from "./fixtures/ask-threads"
import { chatReply } from "./fixtures/ask"
import { routine } from "./fixtures/from-routines"
import { serveAnswers, settled, type Answers } from "./thing-gate"
import { waitUntil } from "./wait-until"

vi.mock("../components/things", () => import("./fake-things"))
// The card itself has tests of its own. What is typed in it stands for what the owner filled in.
vi.mock("../components/routines/routine-draft", () => ({
  RoutineDraft: ({ draft }: { draft: CoreApiRoutineDraft }) => {
    if (draft.routine === undefined) throw new Error("no routine to show")
    return <input aria-label="Name" defaultValue={draft.routine.name} />
  },
}))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const ANSWER =
  "This is how I understand it. It starts when you turn it on in the card."
const SENTENCE = "On the 1st of every month email Rowan about the rent"
const drafted = (draft: CoreApiRoutineDraft): CoreApiAskResponse => ({
  ...chatReply,
  route: "propose",
  answer: ANSWER,
  routine: draft,
})
const note = { routine: routine({ name: "Note to the landlord" }) }

let container: HTMLElement
let root: Root
let answers: Answers
let asked: ReturnType<typeof serveAnswers>
beforeEach(async () => {
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  answers = {
    "/api/core/conversations": listOf(mainListed),
    "/api/core/conversations/ask": {
      id: "ask",
      conversationId: "ask",
      digest: null,
      turns: [],
    },
    "/api/core/ask": drafted(note),
  }
  asked = serveAnswers(answers)
  await settled(() => root.render(<AskView />))
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  clearUserCaches()
  vi.unstubAllGlobals()
})

const write = (field: Element | null, value: string) =>
  settled(() => {
    if (field === null) throw new Error("no field")
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(field) as object,
      "value"
    )?.set?.call(field, value)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
async function send(text: string) {
  await write(container.querySelector("#ask-question"), text)
  await settled(() =>
    container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
  )
}
const card = () => container.querySelector('section[aria-label="Routine"]')
const name = () => card()?.querySelector("input")
const shown = () =>
  waitUntil(() => name() != null, "the routine was never shown")

test("a sentence that comes to a routine is answered with its card, and nothing of a search", async () => {
  await send(SENTENCE)
  await shown()
  expect(
    container.querySelector('[aria-label="eido\'s answer"]')?.textContent
  ).toBe(ANSWER)
  expect(name()?.value).toBe("Note to the landlord")
  expect(container.querySelector('[aria-label="Sources"]')).toBeNull()
  expect(container.textContent).not.toContain("nothing searched")
})

test("what the owner filled in stays when they ask something else", async () => {
  await send(SENTENCE)
  await shown()
  await write(name() ?? null, "Rent note")
  answers["/api/core/ask"] = chatReply
  await send("Thank you")
  expect(container.textContent).toContain(chatReply.answer)
  expect(name()?.value).toBe("Rent note")
})

test("a card that breaks says so and leaves the chat alone", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined)
  answers["/api/core/ask"] = drafted({})
  await send(SENTENCE)
  await waitUntil(
    () => card()?.querySelector("[role=alert]") != null,
    "nothing was said"
  )
  expect(card()?.textContent).toContain("This card stopped working.")
  expect(container.textContent).toContain(ANSWER)
  vi.restoreAllMocks()
})

test("asking for the routines opens them with no question to the model", async () => {
  await send("my routines")
  expect(container.querySelector('[data-thing="routines"]')).not.toBeNull()
  expect(asked.some(({ url }) => url === "/api/core/ask")).toBe(false)
})
