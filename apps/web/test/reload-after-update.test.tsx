// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { GET as health } from "../app/healthz/route"
import { ConnectionBanner } from "../components/connection-banner"
import { ReachabilityProvider } from "../components/reachability"
import { ServerFactsProvider } from "../components/things/server-facts"
import { useReloadAfterUpdate } from "../hooks/use-reload-after-update"
import { holdUnsaved } from "../lib/unsaved-work"
import { followHere } from "../lib/update/watch"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const OLD = "a".repeat(40)
const NEW = "b".repeat(40)

let container: HTMLElement
let root: Root
let visible: DocumentVisibilityState
const reload = vi.fn<() => void>()

beforeEach(() => {
  visible = "visible"
  reload.mockReset()
  window.sessionStorage.clear()
  vi.stubEnv("NEXT_PUBLIC_APP_VERSION", "0.0.1")
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible)
  vi.spyOn(window.location, "reload").mockImplementation(reload)
  // The real route answers, as the process started from `EIDO_RUNNING_COMMIT` would.
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(health()))
  )
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function Page({ busy }: { busy: boolean }) {
  useReloadAfterUpdate(busy)
  return <ConnectionBanner />
}

const show = (busy = false) =>
  act(async () => {
    root.render(
      <ReachabilityProvider>
        <ServerFactsProvider value={{ runningCommit: OLD, devPanel: false }}>
          <Page busy={busy} />
        </ServerFactsProvider>
      </ReachabilityProvider>
    )
    await Promise.resolve()
  })

const turn = (to: DocumentVisibilityState) =>
  act(async () => {
    visible = to
    document.dispatchEvent(new Event("visibilitychange"))
    await Promise.resolve()
  })

/** Away while the stack starts the new build, and back. */
async function updatedWhileAway() {
  await turn("hidden")
  vi.stubEnv("EIDO_RUNNING_COMMIT", NEW)
  await turn("visible")
}

test("says nothing while the same build answers", async () => {
  vi.stubEnv("EIDO_RUNNING_COMMIT", OLD)
  await show()
  await turn("hidden")
  await turn("visible")
  expect(container.textContent).toBe("")
  expect(reload).not.toHaveBeenCalled()
})

test("comes back to the new build after an update while the owner was away, once", async () => {
  vi.stubEnv("EIDO_RUNNING_COMMIT", OLD)
  await show()
  await updatedWhileAway()
  expect(reload).toHaveBeenCalledTimes(1)
  // A page that came back old all the same offers it, and does not go round and round.
  act(() => root.unmount())
  root = createRoot(container)
  await show()
  await turn("hidden")
  await turn("visible")
  expect(reload).toHaveBeenCalledTimes(1)
  expect(container.textContent).toContain("eido was updated.")
})

test("offers it to an owner who is in the page", async () => {
  vi.stubEnv("EIDO_RUNNING_COMMIT", OLD)
  await show()
  vi.stubEnv("EIDO_RUNNING_COMMIT", NEW)
  await act(async () => {
    window.dispatchEvent(new Event("focus"))
    await Promise.resolve()
  })
  expect(container.textContent).toContain("eido was updated.")
  expect(reload).not.toHaveBeenCalled()
  act(() => container.querySelector("button")?.click())
  expect(reload).toHaveBeenCalledTimes(1)
})

test("waits for what is under way, and leaves a page that was touched meanwhile", async () => {
  vi.stubEnv("EIDO_RUNNING_COMMIT", OLD)
  await show(true)
  await updatedWhileAway()
  expect(reload).not.toHaveBeenCalled()
  act(() => {
    window.dispatchEvent(new Event("pointerdown"))
  })
  await show(false)
  expect(reload).not.toHaveBeenCalled()
  expect(container.textContent).toContain("eido was updated.")
})

test("never loads again over something that is not saved", async () => {
  vi.stubEnv("EIDO_RUNNING_COMMIT", OLD)
  const letGo = holdUnsaved(["Who gets what"])
  await show()
  await updatedWhileAway()
  letGo()
  expect(reload).not.toHaveBeenCalled()
  expect(container.textContent).toContain("eido was updated.")
})

test("leaves the page to the card that follows the update", async () => {
  vi.stubEnv("EIDO_RUNNING_COMMIT", OLD)
  await show()
  const done = followHere()
  await updatedWhileAway()
  expect(container.textContent).toBe("")
  // It loads the new app itself. When it did not, the banner offers it.
  act(done)
  expect(reload).not.toHaveBeenCalled()
  expect(container.textContent).toContain("eido was updated.")
})

test("does not load itself from a version on trial", async () => {
  vi.stubEnv("EIDO_RUNNING_COMMIT", OLD)
  await show()
  vi.stubEnv("EIDO_TRIAL", "1")
  await updatedWhileAway()
  expect(reload).not.toHaveBeenCalled()
  expect(container.textContent).toBe("")
  // Live, the same version brings the page forward.
  vi.stubEnv("EIDO_TRIAL", "")
  await turn("hidden")
  await turn("visible")
  expect(reload).toHaveBeenCalledTimes(1)
})
