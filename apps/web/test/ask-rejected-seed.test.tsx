// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { AskView } from "../components/ask-view"
import { setAskSeed } from "../lib/ask-seed"
import { answered } from "./fixtures/ask"
import { needsConnectorReply, proposedOne } from "./fixtures/proposals"
import { withAskThreads } from "./ask-threads-stub"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}))

const SEEDED = {
  question:
    'Eido couldn\'t make this request: "Email Sam". The gate refused email.send (connector_disabled). Which connector or setting is behind that, and how do I change it?',
  request: "Email Sam",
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
  const fetcher = vi.fn<typeof fetch>((url) => {
    if (url === "/api/core/ask") return Promise.resolve(Response.json(answered))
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

test("a seeded question is sent once and answered", async () => {
  const fetcher = stub()
  setAskSeed(SEEDED)
  await flush(() => root.render(<AskView />))
  await settle()
  expect(asks(fetcher)).toHaveLength(1)
  expect(asks(fetcher)[0]?.[1]?.body).toBe(
    JSON.stringify({ question: SEEDED.question })
  )
  expect(
    container.querySelector('[aria-label="Your question"]')?.textContent
  ).toBe(SEEDED.question)
  expect(
    container.querySelector('[aria-label="Eido\'s answer"]')
  ).not.toBeNull()
})

test("React Strict Mode mounting twice still sends it once and shows the answer", async () => {
  const fetcher = stub()
  setAskSeed(SEEDED)
  await flush(() =>
    root.render(
      <React.StrictMode>
        <AskView />
      </React.StrictMode>
    )
  )
  await settle()
  expect(asks(fetcher)).toHaveLength(1)
  expect(
    container.querySelector('[aria-label="Eido\'s answer"]')
  ).not.toBeNull()
})

test("coming back to Ask, or reloading it, sends nothing more", async () => {
  const fetcher = stub()
  setAskSeed(SEEDED)
  await flush(() => root.render(<AskView />))
  await settle()
  await flush(() => root.unmount())
  root = createRoot(container)
  await flush(() => root.render(<AskView />))
  await settle()
  expect(asks(fetcher)).toHaveLength(1)
  expect(container.querySelector('[aria-label="Your question"]')).toBeNull()
  expect(container.textContent).not.toContain("Propose again")
})

test("Ask opened with no seed asks nothing and offers no retry", async () => {
  const fetcher = stub()
  await flush(() => root.render(<AskView />))
  await settle()
  expect(fetcher).not.toHaveBeenCalled()
  expect(container.textContent).not.toContain("Propose again")
})

test("the conversation offers the refused request again, and a retry that works goes to the queue", async () => {
  const fetcher = stub([proposedOne])
  setAskSeed(SEEDED)
  await flush(() => root.render(<AskView />))
  await settle()
  expect(
    container.querySelector('[aria-label="Your request"]')?.textContent
  ).toBe("Email Sam")
  await flush(() => retryButton().click())
  await settle()
  expect(proposals(fetcher)).toHaveLength(1)
  expect(proposals(fetcher)[0]?.[1]?.body).toBe('{"text":"Email Sam"}')
  expect(container.textContent).toContain("1 sent to the Queue")
})

test("a retry core answers with a mail connector question sends the request again on the connector picked", async () => {
  const fetcher = stub([needsConnectorReply, proposedOne])
  setAskSeed(SEEDED)
  await flush(() => root.render(<AskView />))
  await settle()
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
  expect(container.textContent).toContain("1 sent to the Queue")
})
