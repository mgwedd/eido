// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { ChatShell } from "../components/chat-shell"
import { clearUserCaches } from "../lib/clear-user-caches"
import { withAskThreads } from "./ask-threads-stub"
import { answered } from "./fixtures/ask"
import { inbox } from "./fixtures/inbox"
import { KAI, replyIntent, YES } from "./fixtures/replies"
import {
  DECIDE,
  decided,
  NONCE,
  PROPOSE,
  proposed,
  serve,
  signs,
  waits,
} from "./replies-server"
import { settled } from "./thing-gate"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

// Clearing the inbox as a card of the chat that ships: what opens it, what that starts, and where
// the replies that wait are answered.

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true
vi.setConfig({ testTimeout: WAITING_TEST_TIMEOUT_MS })

vi.mock("next/navigation", async (original: () => Promise<object>) => ({
  ...(await original()),
  useRouter: () => ({ push: () => undefined }),
  usePathname: () => "/",
}))

const ASK = "POST /api/core/ask"

let container: HTMLElement
let root: Root
let server: ReturnType<typeof serve>
let passkey: ReturnType<typeof signs>

beforeEach(() => {
  server = serve({
    "GET /api/core/catch-up": inbox(),
    "GET /api/gate/mail/sort": { intentIds: [] },
    "GET /api/gate/approvals": { intents: [] },
    [ASK]: {
      ...answered,
      answer:
        "Clear my inbox: /?open=inbox and http://eido.invalid/?open=inbox",
    },
    [PROPOSE]: proposed(),
    [NONCE]: waits(replyIntent(YES)),
    [DECIDE]: decided("executed"),
  })
  vi.stubGlobal("fetch", withAskThreads(fetch))
  passkey = signs()
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  clearUserCaches()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

const mount = (address: string) => {
  window.history.replaceState(null, "", address)
  return settled(() =>
    root.render(
      <ChatShell facts={{ runningCommit: undefined, devPanel: false }} />
    )
  )
}
const card = (kind: string) =>
  document.querySelector<HTMLElement>(`[data-thing="${kind}"]`)
const shows = (kind: string, text: string) =>
  waitUntil(
    () => card(kind)?.textContent.includes(text) === true,
    `${kind} never showed "${text}"`
  )
const say = async (words: string) => {
  const box = document.querySelector<HTMLTextAreaElement>("#ask-question")
  if (box === null) throw new Error("no question box")
  await settled(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set?.call(box, words)
    box.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await settled(() =>
    box.form?.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true })
    )
  )
}
const press = (kind: string, name: string) => {
  const found = [
    ...(card(kind)?.querySelectorAll<HTMLElement>("button, a") ?? []),
  ].find((control) => control.textContent.startsWith(name))
  if (found === undefined) throw new Error(`no "${name}" in ${kind}`)
  return settled(() => found.click())
}
/** Everything asked for that could change something, or cost a model call. */
const acts = () =>
  server.asked
    .filter(({ method }) => method !== "GET")
    .map(({ method, path }) => `${method} ${path}`)

test("the owner's words open the card with no model call, and it starts nothing", async () => {
  await mount("/")
  await say("Clear my inbox")
  await shows("inbox", "4,812 to clear")
  expect(card("inbox")?.querySelector("h2")?.textContent).toBe(
    "Clear the inbox"
  )
  expect(acts()).toEqual([])
  expect(passkey).not.toHaveBeenCalled()
})

test("an address only opens it, whatever else it says", async () => {
  await mount("/?open=inbox&clear=1&groups=newsletters&approve=1")
  await shows("inbox", "4,812 to clear")
  expect(acts()).toEqual([])
  expect(passkey).not.toHaveBeenCalled()
})

test("an answer that says the words, or the address, opens nothing", async () => {
  await mount("/")
  await say("What does the marina's mail say?")
  await waitUntil(
    () => container.textContent.includes("Clear my inbox: /?open=inbox"),
    "the answer never came"
  )
  expect(acts()).toEqual([ASK])
  expect(card("inbox")).toBeNull()
  expect(document.querySelector('a[href*="open=inbox"]')).toBeNull()
})

test("the replies that wait are answered in their own card, with the prepared mail and its one approval", async () => {
  await mount("/?open=inbox")
  await shows("inbox", "7 replies wait")
  await press("inbox", "7 replies wait")
  await shows("replies", "Kai Mercer")
  // The inbox card has no reply to write or send itself.
  expect(card("inbox")?.querySelector("textarea")).toBeNull()

  await press("replies", "Kai Mercer")
  await waitUntil(
    () => card("replies")?.querySelector("textarea")?.value === YES,
    "the prepared reply never showed"
  )
  expect(acts()).toEqual([])
  await press("replies", "Send with passkey")
  await shows("replies", `Sent to ${KAI}.`)
  expect(server.to(PROPOSE).map(({ body }) => body)).toEqual([
    { obligationId: 12, body: YES, send: true },
  ])
  expect(passkey).toHaveBeenCalledTimes(1)
  expect(acts()).toEqual([PROPOSE, NONCE, DECIDE])
})
