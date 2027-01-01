// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { ChatShell } from "../components/chat-shell"
import { clearUserCaches } from "../lib/clear-user-caches"
import type { PendingIntent } from "../lib/today"
import { withAskThreads } from "./ask-threads-stub"
import { queued } from "./fixtures/queue"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

// The chat with its real cards over one gate: how often all of them together ask what waits.

vi.setConfig({ testTimeout: WAITING_TEST_TIMEOUT_MS })
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const three: readonly PendingIntent[] = ["a", "b", "c"].map((id) => ({
  ...queued[0],
  id: `intent-${id}`,
}))

let container: HTMLElement
let root: Root
let waiting: readonly PendingIntent[]
let reads: number

beforeEach(() => {
  window.history.replaceState(null, "", "/")
  waiting = three
  reads = 0
  vi.stubGlobal(
    "fetch",
    withAskThreads((input) => {
      if (input === "/api/gate/approvals") reads += 1
      return Promise.resolve(
        input === "/api/gate/approvals"
          ? Response.json({ intents: waiting })
          : input === "/api/gate/audit?limit=50&view=actions"
            ? Response.json({ entries: [] })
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

const settle = (ms = 20) =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))
const textOf = (kind: string) =>
  document.querySelector(`[data-thing="${kind}"]`)?.textContent ?? ""
const start = async () => {
  await act(async () => {
    root.render(<ChatShell facts={{ devPanel: false }} />)
    await Promise.resolve()
  })
  await waitUntil(
    () => textOf("day").includes("3 waiting for you"),
    "the day does not say what waits"
  )
}
/** What a link in the chat does. */
const open = async (kind: string) => {
  const link = document.createElement("a")
  link.href = `/?open=${kind}`
  container.querySelector("main")?.append(link)
  act(() => link.click())
  link.remove()
  await waitUntil(
    () =>
      document.querySelector(
        `[data-thing="${kind}"] :is([aria-busy="true"], [data-slot="skeleton"])`
      ) === null && textOf(kind) !== "",
    `${kind} was never drawn`
  )
}

test("the chat asks once what waits as it opens, for the count and the day", async () => {
  await start()
  await settle()
  expect(reads).toBe(1)
})

test.each([
  ["waiting", "3 waiting for you"],
  ["done", "3 waiting for you"],
])("opening %s asks once, for the count and the card", async (kind, says) => {
  await start()
  await settle()
  reads = 0
  await open(kind)
  await settle(200)
  expect(textOf(kind)).toContain(says)
  expect(reads).toBe(1)
})

test("what was decided elsewhere is seen when a card opens, and told to the others with no further read", async () => {
  await start()
  await settle()
  reads = 0
  waiting = three.slice(1)
  await open("waiting")
  await waitUntil(
    () => textOf("day").includes("2 waiting for you"),
    "the day still counts it"
  )
  expect(textOf("waiting")).toContain("2 waiting for you")
  expect(reads).toBe(1)
})
