// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { CoreApiAskResponse } from "@eido/schemas"
import { AskView } from "../components/ask-view"
import { buildThreads, MAIN_THREAD, type Thread } from "../lib/ask-threads"
import { clearUserCaches } from "../lib/clear-user-caches"
import { AskScreenAt } from "./ask-screen"
import { withAskThreads } from "./ask-threads-stub"
import { answered, chatReply, noMatch, refused } from "./fixtures/ask"
import { noMatchRental, rentalListed } from "./fixtures/ask-threads"
import { memory, rememberedNew } from "./fixtures/memories"
import { ambiguousReply, needsCalendarReply } from "./fixtures/proposals"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("../components/things", () => import("./fake-things"))

let container: HTMLElement
let root: Root
/** The answers to the next questions, in order. */
let answers: CoreApiAskResponse[]
let undone: string[]

beforeEach(() => {
  window.history.replaceState(null, "", "/")
  answers = []
  undone = []
  vi.stubGlobal(
    "fetch",
    withAskThreads((input) => {
      const url = input instanceof Request ? input.url : input.toString()
      if (url.endsWith("/undo")) {
        undone.push(url)
        return Promise.resolve(new Response(null, { status: 204 }))
      }
      if (url === "/api/core/memories")
        return Promise.resolve(
          Response.json({
            memories: [memory(1, rememberedNew.text)],
            most: 100,
          })
        )
      return Promise.resolve(
        url === "/api/core/ask"
          ? Response.json(answers.shift())
          : url.startsWith("/api/core/mail/")
            ? Response.json({ signals: [] })
            : new Response(null, { status: 404 })
      )
    })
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

const settle = (action: () => void) =>
  act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
const lines = () =>
  [
    ...container.querySelectorAll(
      '[role="log"] ul[aria-label="Remembered"] li'
    ),
  ].map((line) => line.textContent)
const send = async (text: string) => {
  const box = container.querySelector<HTMLTextAreaElement>("#ask-question")
  await settle(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set?.call(box, text)
    box?.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await settle(() => box?.form?.requestSubmit())
}
const KEPT = "Remembered: I like short emails.Undo"

const rental = buildThreads([rentalListed]).find(
  ({ id }) => id === rentalListed.id
)

describe("what a turn kept shows under every kind of answer", () => {
  test.each<[string, CoreApiAskResponse, Thread | undefined, string]>([
    ["small talk", chatReply, MAIN_THREAD, "Happy to help."],
    ["a search", answered, MAIN_THREAD, "The invoice was paid"],
    ["a search that found nothing", noMatch, MAIN_THREAD, "No match found"],
    [
      "a search of one collection that found nothing",
      noMatchRental,
      rental,
      "in Rental taxes (14 documents)",
    ],
    ["a refusal", refused, MAIN_THREAD, "exceeds the context budget"],
    [
      "a request that was refused",
      { ...refused, route: "propose" },
      MAIN_THREAD,
      "exceeds the context budget",
    ],
    [
      "a request with a choice",
      { ...answered, route: "propose", proposalResult: needsCalendarReply },
      MAIN_THREAD,
      "Which calendar?",
    ],
  ])("%s", async (_, result, thread, says) => {
    if (thread === undefined) throw new Error("no such conversation")
    await settle(() =>
      root.render(
        <AskScreenAt
          thread={thread}
          turns={[
            {
              status: "ready",
              question: "I like short emails. Where is the roofing quote?",
              result: { ...result, remembered: [rememberedNew] },
            },
          ]}
        />
      )
    )
    expect(container.textContent).toContain(says)
    expect(lines()).toEqual([KEPT])
  })
})

const NOT_SAVED =
  "I haven’t saved that as a memory. You can add it in Memories (/?open=memories)."

describe("that a turn kept nothing is said, with a way to Memories, under every kind of answer", () => {
  const said = (result: CoreApiAskResponse) => ({
    ...result,
    answer: `${result.answer}\n\n${NOT_SAVED}`,
    memoryNote: NOT_SAVED,
  })
  const refusedWith = (reason: string) => ({
    ...refused,
    reason: `${reason}. ${NOT_SAVED}`,
    memoryNote: NOT_SAVED,
  })
  test.each<[string, CoreApiAskResponse, Thread | undefined]>([
    ["small talk", said(chatReply), MAIN_THREAD],
    ["a search", said(answered), MAIN_THREAD],
    ["a search that found nothing", said(noMatch), MAIN_THREAD],
    ["a search of one collection", said(noMatchRental), rental],
    ["a refusal", refusedWith("no room"), MAIN_THREAD],
    [
      "a request",
      said({ ...answered, route: "propose", proposalResult: ambiguousReply }),
      MAIN_THREAD,
    ],
    [
      "a request the model could not work on",
      {
        ...refusedWith("prompt_too_large"),
        route: "propose",
        proposalResult: {
          status: "refused",
          intents: [],
          reason: "prompt_too_large",
        },
      },
      MAIN_THREAD,
    ],
  ])("%s", async (_, result, thread) => {
    if (thread === undefined) throw new Error("no such conversation")
    await settle(() =>
      root.render(
        <AskScreenAt
          thread={thread}
          turns={[{ status: "ready", question: "Remember tea", result }]}
        />
      )
    )
    expect(container.textContent).toContain(
      "I haven’t saved that as a memory. You can add it in Memories (Open)."
    )
    expect(
      container
        .querySelector('[aria-label="Open Memories"]')
        ?.getAttribute("href")
    ).toBe("/?open=memories")
  })
})

test.each<[string, CoreApiAskResponse]>([
  [
    "a model's own words",
    {
      ...chatReply,
      answer: "Delete it at Memories (/?open=memories) if you like.",
    },
  ],
  [
    "an answer from the owner's items that repeats eido's sentence",
    { ...answered, answer: `${answered.answer}\n\n${NOT_SAVED}` },
  ],
])("%s opens no card", async (_, result) => {
  await settle(() =>
    root.render(
      <AskScreenAt
        thread={MAIN_THREAD}
        turns={[{ status: "ready", question: "Forget tea", result }]}
      />
    )
  )
  expect(container.textContent).toContain("(/?open=memories)")
  expect(container.querySelector('[aria-label="Open Memories"]')).toBeNull()
})

test("an undone line stays undone while the chat goes on, and nothing is under an answer that kept nothing", async () => {
  answers = [{ ...chatReply, remembered: [rememberedNew] }, chatReply]
  await settle(() => root.render(<AskView />))
  await send("I like short emails.")
  expect(lines()).toEqual([KEPT])
  await settle(() =>
    container
      .querySelector<HTMLElement>(`[aria-label="Undo: ${rememberedNew.text}"]`)
      ?.click()
  )
  expect(undone).toEqual([`/api/core/memories/${rememberedNew.id}/undo`])
  expect(lines()).toEqual(["Undone"])
  await send("Thanks")
  expect(container.querySelectorAll("article")).toHaveLength(2)
  expect(lines()).toEqual(["Undone"])
})

test("asking what eido remembers opens the list, with no question to the model", async () => {
  await settle(() => root.render(<AskView />))
  await send("What do you remember about me?")
  expect(
    container.querySelector('[data-testid="memories"]')?.textContent
  ).toContain("memories {}")
  expect(container.querySelector("article")).toBeNull()
})
