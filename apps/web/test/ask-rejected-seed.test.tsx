// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { AskView } from "../components/ask-view"
import { clearUserCaches } from "../lib/clear-user-caches"
import { answered } from "./fixtures/ask"
import {
  ambiguousReply,
  needsConnectorReply,
  proposedOne,
} from "./fixtures/proposals"
import { askedWith, withAskThreads } from "./ask-threads-stub"

vi.mock("../components/things", () => import("./fake-things"))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}))

const WHY =
  'Eido couldn\'t make this request: "Email Sam". The gate refused email.send (ambiguous_operation). Which connector or setting is behind that, and how do I change it?'
const refusedTurn = {
  ...answered,
  answer: "Proposed 1 change for your approval: email.send.",
  citations: [],
  followUps: [],
  route: "propose",
  proposalResult: ambiguousReply,
}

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
  clearUserCaches()
  vi.unstubAllGlobals()
})

async function flush(action: () => void) {
  await act(() => Promise.resolve().then(action))
}

/** Lets the mount effects, the timer that sends the seed and the stubbed network settle. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await act(() => Promise.resolve())
}

function stub(proposals: unknown[] = []) {
  const replies = [...proposals]
  const fetcher = vi.fn<typeof fetch>((url, init) => {
    if (url === "/api/core/ask")
      return Promise.resolve(
        Response.json(
          JSON.stringify(askedWith(init)) === '{"question":"Email Sam"}'
            ? refusedTurn
            : answered
        )
      )
    if (url === "/api/core/proposals")
      return Promise.resolve(Response.json(replies.shift()))
    return Promise.resolve(Response.json({ signals: [] }))
  })
  vi.stubGlobal("fetch", withAskThreads(fetcher))
  return fetcher
}

const asks = (fetcher: ReturnType<typeof stub>) =>
  fetcher.mock.calls.filter((call) => call[0] === "/api/core/ask")
const proposals = (fetcher: ReturnType<typeof stub>) =>
  fetcher.mock.calls.filter((call) => call[0] === "/api/core/proposals")

function retryButton(): HTMLButtonElement {
  const button = [
    ...container.querySelectorAll<HTMLButtonElement>("button"),
  ].find((item) => item.textContent === "Propose again")
  if (!button) throw new Error("Propose again button missing")
  return button
}

/** Opens the chat and asks for something the gate refuses whole. */
async function ask(node = <AskView />) {
  await flush(() => root.render(node))
  const box = container.querySelector<HTMLTextAreaElement>("#ask-question")
  if (!box) throw new Error("Question box missing")
  await flush(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set?.call(box, "Email Sam")
    box.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await flush(() =>
    box.form?.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true })
    )
  )
  await settle()
}

test("a request the gate refuses whole is followed, once, by the question why", async () => {
  const fetcher = stub()
  await ask()
  expect(asks(fetcher).map((call) => askedWith(call[1]))).toEqual([
    { question: "Email Sam" },
    { question: WHY },
  ])
  expect(
    [...container.querySelectorAll('[aria-label="Your question"]')].map(
      (bubble) => bubble.textContent
    )
  ).toEqual(["Email Sam", WHY])
  expect(
    container.querySelector('[aria-label="Eido\'s answer"]')
  ).not.toBeNull()
  expect(container.querySelector('[data-thing="waiting"]')).toBeNull()
})

test("React Strict Mode mounting twice asks why once too", async () => {
  const fetcher = stub()
  await ask(
    <React.StrictMode>
      <AskView />
    </React.StrictMode>
  )
  expect(asks(fetcher)).toHaveLength(2)
})

test("a question that was answered offers no retry", async () => {
  stub()
  await flush(() => root.render(<AskView />))
  await settle()
  expect(container.textContent).not.toContain("Propose again")
})

test("the refused request can be proposed again under the answer, and what then waits opens", async () => {
  const fetcher = stub([proposedOne])
  await ask()
  expect(
    container.querySelector('[aria-label="Your request"]')?.textContent
  ).toBe("Email Sam")
  await flush(() => retryButton().click())
  await settle()
  expect(proposals(fetcher)).toHaveLength(1)
  expect(proposals(fetcher)[0]?.[1]?.body).toBe('{"text":"Email Sam"}')
  expect(container.textContent).toContain("1 sent for your approval")
  expect(
    container.querySelector('[data-thing="waiting"]')?.textContent
  ).toContain('{"intent":"intent-approval-1"}')
})

test("a retry that is refused again does not ask why a second time", async () => {
  const fetcher = stub([ambiguousReply])
  await ask()
  await flush(() => retryButton().click())
  await settle()
  expect(asks(fetcher)).toHaveLength(2)
})

test("a retry core answers with a mail connector question sends the request again on the connector picked", async () => {
  const fetcher = stub([needsConnectorReply, proposedOne])
  await ask()
  await flush(() => retryButton().click())
  await settle()
  const choice = [
    ...container.querySelectorAll<HTMLButtonElement>("button"),
  ].find((item) => item.textContent === "casey@proton.example.invalid")
  if (!choice) throw new Error("Connector choice missing")
  await flush(() => choice.click())
  await settle()
  expect(proposals(fetcher).map((call) => call[1]?.body)).toEqual([
    '{"text":"Email Sam"}',
    '{"text":"Email Sam","connector":"proton-mail"}',
  ])
  expect(container.textContent).toContain("1 sent for your approval")
})
