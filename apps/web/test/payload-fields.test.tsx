// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, test, vi } from "vitest"
import { PayloadFields } from "../components/approval-parts"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

async function shown(id: string, response: () => Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(response))
  const host = document.body.appendChild(document.createElement("div"))
  await act(async () => {
    createRoot(host).render(
      <PayloadFields
        fields={[{ label: "Calendar", value: id, source: "calendars" }]}
      />
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await vi.waitFor(() =>
    expect(host.querySelector('[aria-label="Loading name"]')).toBeNull()
  )
  return host.querySelector("dd")?.textContent
}

const targets = () =>
  Promise.resolve(
    Response.json({
      calendars: [{ id: "cal-home", title: "Home" }],
      reminderLists: [],
    })
  )

test("a calendar is shown by its name", async () => {
  expect(await shown("cal-home", targets)).toBe("Home")
})

test("a calendar core does not list is shown by its id", async () => {
  expect(await shown("cal-gone", targets)).toBe("cal-gone")
})

test("a calendar is shown by its id when core cannot be reached", async () => {
  expect(
    await shown("cal-home", () => Promise.reject(new TypeError("network")))
  ).toBe("cal-home")
})
