// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { AlertsStoppedLine } from "../components/alerts-stopped-line"
import { storedPushRegistration } from "../lib/push"
import { fakeBrowser, storeRegistration } from "./push-device"
;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root

beforeEach(() => {
  localStorage.clear()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

/** The gate's list of subscriptions, or a gate that does not answer. */
function gate(ids: string[] | "down") {
  const fetchMock = vi.fn<typeof fetch>(() =>
    ids === "down"
      ? Promise.reject(new TypeError("net"))
      : Promise.resolve(
          Response.json({
            subscriptions: ids.map((id) => ({ id })),
          })
        )
  )
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

async function show(browser: ReturnType<typeof fakeBrowser>) {
  await act(async () => {
    root.render(<AlertsStoppedLine device={browser.device} />)
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const TEXT = "Alerts stopped on this device"

test("says that alerts stopped when the gate dropped this device, and links to turning them on", async () => {
  storeRegistration("sub-1")
  gate([])
  await show(fakeBrowser({ subscribed: true }))
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    TEXT
  )
  expect(container.querySelector("a")?.getAttribute("href")).toBe(
    "/settings#notifications"
  )
})

test("says so when the browser dropped the subscription the gate still has", async () => {
  storeRegistration("sub-1")
  gate(["sub-1"])
  await show(fakeBrowser({ subscribed: false }))
  expect(container.textContent).toContain(TEXT)
})

test("asks nothing and says nothing on a device whose alerts were never on", async () => {
  const fetchMock = gate([])
  await show(fakeBrowser({ subscribed: false }))
  expect(container.textContent).toBe("")
  expect(fetchMock).not.toHaveBeenCalled()
})

test.each([
  ["they work", ["sub-1"], { subscribed: true }],
  ["the gate does not answer", "down", { subscribed: true }],
  [
    "the owner blocked them in the device's settings",
    [],
    { permission: "denied" },
  ],
] as const)("says nothing when %s", async (_, ids, browser) => {
  storeRegistration("sub-1")
  gate(ids === "down" ? ids : [...ids])
  await show(fakeBrowser(browser))
  expect(container.textContent).toBe("")
  expect(storedPushRegistration()).not.toBeNull()
})

test("stays away once the owner leaves them off", async () => {
  storeRegistration("sub-1")
  gate([])
  const browser = fakeBrowser({ subscribed: true })
  await show(browser)
  const leave = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Leave them off"
  )
  act(() => leave?.click())
  expect(container.textContent).toBe("")
  act(() => root.unmount())
  root = createRoot(container)
  await show(browser)
  expect(container.textContent).toBe("")
})
