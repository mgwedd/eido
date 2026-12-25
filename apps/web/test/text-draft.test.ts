// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest"
import { clearUserCaches } from "../lib/clear-user-caches"
import { readTextDraft, saveTextDraft } from "../lib/text-draft"

afterEach(() => {
  vi.restoreAllMocks()
  clearUserCaches()
})

const LEASE = { text: "When does the lease end?", typed: true }
/** A reload starts the module over. */
async function afterReload() {
  vi.resetModules()
  return (await import("../lib/text-draft")).readTextDraft("ask")
}

test("the box keeps its words and whether they were typed, so a reload finds both", async () => {
  saveTextDraft("ask", LEASE)
  expect(await afterReload()).toEqual(LEASE)
  saveTextDraft("ask", { ...LEASE, typed: false })
  expect(await afterReload()).toEqual({ ...LEASE, typed: false })
})

test.each([
  "When does the lease end?",
  "42",
  "null",
  '{"text":7,"typed":true}',
])(
  "a stored draft that says nothing of typing is not typed: %s",
  async (text) => {
    window.sessionStorage.setItem("eido.ask.draft", text)
    expect(await afterReload()).toEqual({ text, typed: false })
  }
)

test("an emptied box and an ended session leave nothing behind", () => {
  saveTextDraft("ask", LEASE)
  saveTextDraft("ask", { text: "", typed: true })
  expect(window.sessionStorage.length).toBe(0)
  saveTextDraft("ask", { text: "Remind me to call the plumber", typed: true })
  clearUserCaches()
  expect(readTextDraft("ask").text).toBe("")
  expect(window.sessionStorage.length).toBe(0)
})

test("blocked storage still keeps the words while the page is open", () => {
  const blocked = () => {
    throw new DOMException("blocked", "SecurityError")
  }
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked)
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked)
  expect(readTextDraft("ask").text).toBe("")
  saveTextDraft("ask", LEASE)
  expect(readTextDraft("ask")).toEqual(LEASE)
})
