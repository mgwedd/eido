// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { DevicesView } from "../components/devices-view"
import { OpenThingProvider } from "../components/things/context"
import { NOW, recoveryFixtures } from "./fixtures/recovery"
import {
  activePasskey,
  currentPasskey,
  deviceKey,
  revokedPasskey,
} from "./fixtures/settings"
import { fakeBrowser, storeRegistration } from "./push-device"

const admin = vi.hoisted(() => ({ sessionEnded: vi.fn() }))
vi.mock("../components/admin-step-up", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useAdmin: () => admin,
}))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const PASSKEYS = "GET /passkeys"
const ALERTS = "GET /push/subscriptions"
const STATUS = "GET /passkey/status"

let container: HTMLElement
let root: Root
/** What each route answers now; a route that is not here is a network failure. */
let answers: Record<string, () => Response>
let calls: string[]
const open = vi.fn()

const credential = (recovery?: unknown) => () =>
  Response.json({
    enrolled: true,
    revoked: false,
    sessionExpiresAt: null,
    ...(recovery === undefined ? {} : { recovery }),
  })
const alertsTo =
  (...ids: string[]) =>
  () =>
    Response.json({
      subscriptions: ids.map((id, index) => ({
        id,
        addedAt: `2026-10-0${String(index + 1)}T12:00:00.000Z`,
      })),
    })
const keys =
  (...passkeys: (typeof activePasskey)[]) =>
  () =>
    Response.json({ passkeys })

beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(NOW)
  calls = []
  answers = {
    [PASSKEYS]: keys(activePasskey, currentPasskey, deviceKey, revokedPasskey),
    [ALERTS]: alertsTo(),
    [STATUS]: credential(),
  }
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${url.replace("/api/gate", "")}`
      calls.push(key)
      const answer = answers[key]
      return answer
        ? Promise.resolve(answer())
        : Promise.reject(new TypeError("network"))
    })
  )
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  admin.sessionEnded.mockReset()
  open.mockReset()
})

const settled = (action: () => void) =>
  act(async () => {
    action()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

const render = (size: "card" | "full", subscribed = false) =>
  settled(() =>
    root.render(
      <OpenThingProvider value={open}>
        <DevicesView
          size={size}
          pushDevice={fakeBrowser({ subscribed }).device}
        />
      </OpenThingProvider>
    )
  )

const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === label
  )
const press = (label: string) => {
  expect(button(label), `no button ${label}`).toBeDefined()
  return settled(() => button(label)?.click())
}
const rows = (label: string) =>
  [...container.querySelectorAll(`[aria-label="${label}"] li`)].map(
    (li) => li.textContent
  )
const alert = () => container.querySelector('[role="alert"]')?.textContent

test("the card lists the keys that work, this device first, and offers to add one", async () => {
  await render("card")
  const listed = rows("Passkeys")
  expect(listed).toHaveLength(3)
  expect(listed[0]).toContain("This device")
  expect(listed.join()).not.toContain("Revoked")
  expect(button("Revoke passkey aaaaaaaa")).toBeDefined()
  expect(button("Add a device")).toBeDefined()
  expect(container.textContent).not.toContain("started a recovery")
  await press("Alerts, recovery and revoked keys")
  expect(open).toHaveBeenCalledWith("devices", {}, { full: true })
})

test("the card stops at four keys and says how many more there are", async () => {
  const more = ["1", "2", "3"].map((n) => ({
    ...activePasskey,
    fingerprint: n.repeat(64),
  }))
  answers[PASSKEYS] = keys(activePasskey, currentPasskey, deviceKey, ...more)
  await render("card")
  expect(rows("Passkeys")).toHaveLength(4)
  expect(button("2 more, alerts and recovery")).toBeDefined()
})

test("full size lists revoked keys last", async () => {
  await render("full")
  const listed = rows("Passkeys")
  expect(listed).toHaveLength(4)
  expect(listed[3]).toContain("Revoked")
})

test("a recovery that is under way shows in the card too, and opens", async () => {
  answers[STATUS] = credential(recoveryFixtures.pending)
  await render("card")
  expect(container.textContent).toContain("Someone started a recovery")
  expect(container.textContent).toContain("It can be finished in 23h")
  await press("Open recovery")
  expect(open).toHaveBeenCalledWith("recovery")
})

test.each([
  ["matured", recoveryFixtures.matured, "It can be finished now"],
  ["expired", recoveryFixtures.expired, "None is under way"],
])("a recovery that is %s", async (_, recovery, line) => {
  answers[STATUS] = credential(recovery)
  await render("full")
  expect(container.textContent).toContain(line)
})

test("a recovery that cannot be read is not called absent", async () => {
  delete answers[STATUS]
  await render("full")
  expect(container.textContent).toContain("Could not be checked")
  expect(container.textContent).not.toContain("None is under way")
})

test("alerts on another device can be stopped, and the list is read again", async () => {
  storeRegistration("here-0001")
  answers[ALERTS] = alertsTo("gone-0002-long", "here-0001")
  answers["POST /push/gone-0002-long/remove"] = () => {
    answers[ALERTS] = alertsTo("here-0001")
    return Response.json({ id: "gone-0002-long" })
  }
  await render("full", true)
  expect(rows("Browsers that get alerts")).toEqual([
    "This deviceAdded Oct 2, 2026Stop",
    "Another iPhone, iPad or MacAdded Oct 1, 2026Stop",
  ])
  await press("Stop alerts on another device, added Oct 1, 2026")
  expect(calls).toContain("POST /push/gone-0002-long/remove")
  expect(rows("Browsers that get alerts")).toEqual([
    "This deviceAdded Oct 1, 2026Stop",
  ])
  // This device's own registration is untouched.
  expect(localStorage.getItem("eido.push.registration")).toContain("here-0001")
})

test("a gate that does not say when leaves the date out, and shows no id", async () => {
  answers[ALERTS] = () =>
    Response.json({ subscriptions: [{ id: "gone-0002" }] })
  await render("full")
  expect(rows("Browsers that get alerts")).toEqual([
    "Another iPhone, iPad or MacStop",
  ])
  expect(button("Stop alerts on another device")).toBeDefined()
})

test("stopping alerts here also forgets this device's registration", async () => {
  storeRegistration("here-0001")
  answers[ALERTS] = alertsTo("here-0001")
  answers["POST /push/here-0001/remove"] = () =>
    Response.json({ id: "here-0001" })
  await render("full", true)
  await press("Stop alerts on this device")
  expect(localStorage.getItem("eido.push.registration")).toBeNull()
})

test("alerts that could not be stopped say why, and an ended session signs in again", async () => {
  answers[ALERTS] = alertsTo("gone-0002")
  await render("full")
  await press("Stop alerts on another device, added Oct 1, 2026")
  expect(alert()).toBe("No answer from your Mac.")
  answers["POST /push/gone-0002/remove"] = () =>
    new Response("{}", { status: 401 })
  await press("Stop alerts on another device, added Oct 1, 2026")
  expect(admin.sessionEnded).toHaveBeenCalledTimes(1)
})

test("no alerts and an unreadable list each say so", async () => {
  await render("full")
  expect(container.textContent).toContain("No browser gets alerts.")
  act(() => root.unmount())
  root = createRoot(container)
  answers[ALERTS] = () => new Response("{}", { status: 500 })
  await render("full")
  expect(alert()).toBe("Could not read where alerts go.")
  act(() => root.unmount())
  root = createRoot(container)
  delete answers[ALERTS]
  await render("full")
  expect(alert()).toBe(
    "No answer from your Mac. Check that Tailscale is connected."
  )
})

test("passkeys that cannot be read say so, and Retry reads them", async () => {
  answers[PASSKEYS] = () => new Response("{}", { status: 500 })
  await render("card")
  expect(alert()).toBe("Your passkeys could not be read.")
  answers[PASSKEYS] = keys(currentPasskey)
  await press("Retry")
  expect(rows("Passkeys")).toHaveLength(1)
})

test("a session that ended sends the owner to sign in", async () => {
  answers[PASSKEYS] = () => new Response("{}", { status: 401 })
  await render("card")
  expect(admin.sessionEnded).toHaveBeenCalledTimes(1)
})

test("coming back reads again, and what was read stays when the gate is away", async () => {
  await render("card")
  const comeBack = () =>
    settled(() => {
      vi.setSystemTime(Date.now() + 60_000)
      window.dispatchEvent(new Event("focus"))
    })
  answers = {}
  await comeBack()
  expect(rows("Passkeys")).toHaveLength(3)
  answers = {
    [PASSKEYS]: keys(currentPasskey),
    [ALERTS]: alertsTo(),
    [STATUS]: credential(),
  }
  await comeBack()
  expect(rows("Passkeys")).toHaveLength(1)
})
