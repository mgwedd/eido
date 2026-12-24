// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { ThemeProvider } from "../components/theme-provider"
import { SettingsView } from "../components/settings-view"
import { OpenThingProvider } from "../components/things/context"
import { permissions } from "./fixtures/settings"
import { fakeBrowser } from "./push-device"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  document.documentElement.className = ""
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const requestUrl = (input: RequestInfo | URL): string =>
  typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url

type Routes = Partial<Record<string, () => Response | Promise<Response>>>

const ok = (body: unknown) => () => new Response(JSON.stringify(body))

function gate(routes: Routes) {
  const fn = vi.fn((input: RequestInfo | URL) => {
    const handler = routes[requestUrl(input)]
    return handler
      ? Promise.resolve(handler())
      : Promise.reject(new TypeError("net"))
  })
  vi.stubGlobal("fetch", fn)
  return fn
}

const PERMISSIONS = "/api/gate/permissions"
const healthy: Routes = { [PERMISSIONS]: ok(permissions) }

const open = vi.fn()
/** Settings where this browser cannot take alerts, so only the permissions are read. */
async function render(size?: "card" | "full") {
  await act(async () => {
    root.render(
      <ThemeProvider>
        <OpenThingProvider value={open}>
          <SettingsView
            size={size}
            pushDevice={fakeBrowser({ supported: false }).device}
          />
        </OpenThingProvider>
      </ThemeProvider>
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const text = () => container.textContent ?? ""
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === label)
const press = (label: string) =>
  act(async () => {
    button(label)?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

test("what eido may do is listed in words, once, with why when it may not", async () => {
  gate(healthy)
  await render()
  const rows = [
    ...container.querySelectorAll('[aria-label="What eido may do"] li'),
  ]
  expect(rows.map((row) => row.textContent)).toEqual([
    "Reminders · Create reminderRuns without asking",
    "Email · SendNeeds approval",
    "Files · Move file to trashNot allowed. Its connector was set up without this.",
  ])
  expect(
    rows.map((row) =>
      row.querySelector("[data-mark]")?.getAttribute("data-mark")
    )
  ).toEqual(["so", "waits", "stopped"])
  // It only changes on the Mac or in "Who gets what", so nothing here edits it.
  expect(rows.flatMap((row) => [...row.querySelectorAll("button, a")])).toEqual(
    []
  )
})

test("a list the gate cannot read says so, and Retry reads it again", async () => {
  gate({ [PERMISSIONS]: () => new Response("{}", { status: 500 }) })
  await render()
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Could not read what eido may do from the gate."
  )
  gate(healthy)
  await press("Retry")
  expect(text()).toContain("Email · Send")
})

test("an unreachable gate says so and leaves the look usable", async () => {
  gate({})
  await render()
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Can't reach the gate on the host."
  )
  expect(button("Light")).toBeDefined()
})

test("an expired session sends the owner to unlock", async () => {
  gate({ [PERMISSIONS]: () => new Response("{}", { status: 401 }) })
  const replace = vi.fn()
  vi.stubGlobal("location", {
    ...window.location,
    replace,
    pathname: "/",
    search: "?open=look",
  })
  await render()
  expect(replace).toHaveBeenCalledTimes(1)
  expect(String(replace.mock.calls[0]?.[0])).toBe(
    "/unlock?next=%2F%3Fopen%3Dlook&expired=1"
  )
})

test("the theme defaults to dark, and a pick is kept on this device and nothing else is", async () => {
  gate(healthy)
  await render()
  const radios = () =>
    [...container.querySelectorAll('[role="radio"]')].map((r) => [
      r.textContent,
      r.getAttribute("aria-checked"),
    ])
  expect(radios()).toEqual([
    ["Dark", "true"],
    ["Light", "false"],
    ["System", "false"],
  ])
  await press("Light")
  expect(radios()[1]).toEqual(["Light", "true"])
  expect(document.documentElement.classList.contains("dark")).toBe(false)
  expect(Object.keys(localStorage)).toEqual(["theme"])
  expect(localStorage.getItem("theme")).toBe("light")
  expect(sessionStorage.length).toBe(0)
})

test("full size lists every shortcut under its group", async () => {
  gate(healthy)
  await render()
  const anywhere = [...container.querySelectorAll("section")].find(
    (section) => section.querySelector("h3")?.textContent === "Anywhere"
  )
  expect(anywhere?.textContent).toContain("?Show shortcuts")
  expect(anywhere?.textContent).toContain("dToggle theme")
})

test("the card holds the look, alerts and a few shortcuts, reads no list, and opens the rest", async () => {
  const fetchMock = gate(healthy)
  await render("card")
  expect(button("Dark")).toBeDefined()
  expect(
    container.querySelector('[role="switch"]')?.getAttribute("aria-label")
  ).toBe("Alerts on this device")
  expect(container.querySelectorAll("dt")).toHaveLength(4)
  expect(fetchMock).not.toHaveBeenCalled()
  const more = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("what eido may do")
  )
  act(() => more?.click())
  expect(open).toHaveBeenCalledWith("look", {}, { full: true })
})
