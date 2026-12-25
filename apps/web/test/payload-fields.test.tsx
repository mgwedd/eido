// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, test, vi } from "vitest"
import { PayloadFields } from "../components/approval-parts"
import { OpenThingProvider, type Open } from "../components/things/context"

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

const FILES = [
  {
    name: "survey.pdf",
    mime: "application/pdf",
    size: 2_400_000,
    documentId: "doc-1",
  },
  { name: "notes.txt" },
]

function drawFiles(files: typeof FILES, to: string | undefined, open: Open) {
  const host = document.body.appendChild(document.createElement("div"))
  act(() => {
    createRoot(host).render(
      <OpenThingProvider value={open}>
        <PayloadFields
          fields={[{ label: "Files", value: "", files }]}
          to={to}
        />
      </OpenThingProvider>
    )
  })
  return host
}

test("each file is a row with its type and size, and says how many leave and to whom", () => {
  const host = drawFiles(FILES, "dana@example.invalid", vi.fn())
  expect(
    [...host.querySelectorAll("li")].map((row) => row.textContent)
  ).toEqual(["survey.pdfapplication/pdf, 2.4 MBLook", "notes.txt"])
  expect(host.querySelector("section > p")?.textContent).toBe(
    "2 files leave your Mac, to dana@example.invalid"
  )
})

test("a file eido holds opens in its own card; one it does not hold has no way to look", () => {
  const open = vi.fn()
  const host = drawFiles(FILES, undefined, open)
  const buttons = host.querySelectorAll("button")
  expect(buttons).toHaveLength(1)
  act(() => buttons[0]?.click())
  expect(open).toHaveBeenCalledWith("document", { id: "doc-1" })
  expect(host.querySelector("section > p")).toBeNull()
})

test("one file is counted as one", () => {
  expect(drawFiles(FILES.slice(0, 1), "Drafts", vi.fn()).textContent).toContain(
    "1 file leaves your Mac, to Drafts"
  )
})
