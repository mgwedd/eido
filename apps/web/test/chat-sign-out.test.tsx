// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { AskView } from "../components/ask-view"
import { QueueCountProvider } from "../components/queue-count"
import { holdRoutesDraft } from "../lib/admin/routes-draft"
import { clearUserCaches } from "../lib/clear-user-caches"
import { withAskThreads } from "./ask-threads-stub"
import { listOf, rentalListed } from "./fixtures/ask-threads"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("../components/things", () => import("./fake-things"))

const LOGOUT = "/api/gate/auth/logout"
let container: HTMLElement
let root: Root
let calls: string[]
let went: string[]

const settle = (action: () => void) =>
  act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
const press = (label: string) =>
  settle(() => {
    const found = [
      ...document.querySelectorAll<HTMLElement>("button, [role=option]"),
    ].find((one) => one.textContent?.startsWith(label))
    if (found === undefined) throw new Error(`Missing: ${label}`)
    found.click()
  })
const asking = () => document.querySelector('[role="alertdialog"]')
const signedOut = () => calls.includes(LOGOUT)
/** Whether the page goes without the browser asking. */
const leaves = () => {
  const event = new Event("beforeunload", { cancelable: true })
  window.dispatchEvent(event)
  return !event.defaultPrevented
}
const signOut = async () => {
  await press("Everything")
  await press("Sign out")
}

const mount = async () => {
  await settle(() =>
    root.render(
      <QueueCountProvider>
        <AskView />
      </QueueCountProvider>
    )
  )
}

beforeEach(() => {
  calls = []
  went = []
  window.history.replaceState(null, "", "/?open=bills")
  vi.spyOn(window.location, "href", "set").mockImplementation((href) => {
    went.push(href)
  })
  vi.stubGlobal(
    "fetch",
    withAskThreads(
      (input) => {
        if (typeof input === "string") calls.push(input)
        return Promise.resolve(new Response(null, { status: 503 }))
      },
      { list: listOf(rentalListed) }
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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// One test: a page that signed out never asks again, so nothing can follow it on the same page.
test("signing out asks about what is not saved while the session can still save it, and only then", async () => {
  await mount()
  await press("bills edit")
  await signOut()
  expect(asking()?.textContent).toContain(
    "What you changed in Bills and dates is not saved."
  )
  expect(signedOut()).toBe(false)
  await press("Stay")
  expect(asking()).toBeNull()
  expect(signedOut()).toBe(false)
  expect(leaves()).toBe(false)

  // Edits to the AI models wait in the page though their card is closed.
  await press("bills save")
  expect(leaves()).toBe(true)
  holdRoutesDraft({ buckets: [] }, [])
  expect(leaves()).toBe(false)
  await press("bills edit")
  await signOut()
  expect(asking()?.textContent).toContain(
    "What you changed in AI model and Bills and dates is not saved."
  )

  await settle(() =>
    [...(asking()?.querySelectorAll("button") ?? [])].at(-1)?.click()
  )
  expect(signedOut()).toBe(true)
  expect(went).toEqual(["/unlock"])
  expect(leaves()).toBe(true)
})
