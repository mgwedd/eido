// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { ThemeProvider } from "../components/theme-provider"
import { SettingsView } from "../components/settings-view"
import { OpenThingProvider } from "../components/things/context"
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

const open = vi.fn()
/** Settings where this browser cannot take alerts, so nothing is read. */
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

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === label)
const press = (label: string) =>
  act(async () => {
    button(label)?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

test("the theme defaults to dark, and a pick is kept on this device and nothing else is", async () => {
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
  await render()
  const anywhere = [...container.querySelectorAll("section")].find(
    (section) => section.querySelector("h3")?.textContent === "Anywhere"
  )
  expect(anywhere?.textContent).toContain("?Show shortcuts")
  expect(anywhere?.textContent).toContain("dToggle theme")
})

test("the card holds the look, alerts and a few shortcuts, reads nothing, and opens the rest", async () => {
  const fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
  await render("card")
  expect(button("Dark")).toBeDefined()
  expect(container.textContent).toContain(
    "Alerts on this deviceAbout alertsNot supported in this browser"
  )
  expect(container.querySelectorAll("dt")).toHaveLength(4)
  expect(fetchMock).not.toHaveBeenCalled()
  const more = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("more shortcuts")
  )
  act(() => more?.click())
  expect(open).toHaveBeenCalledWith("look", {}, { full: true })
})
