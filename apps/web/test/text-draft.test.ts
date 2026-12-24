// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest"
import { clearUserCaches } from "../lib/clear-user-caches"
import { readTextDraft, saveTextDraft } from "../lib/text-draft"

afterEach(() => {
  vi.restoreAllMocks()
  clearUserCaches()
})

test("each box keeps its own words, in session storage so a reload finds them", async () => {
  saveTextDraft("ask", "When does the lease end?")
  saveTextDraft("request", "Remind me to call the plumber")
  expect(window.sessionStorage.getItem("eido.ask.draft")).toBe(
    "When does the lease end?"
  )
  // A reload starts the module over.
  vi.resetModules()
  const reloaded = await import("../lib/text-draft")
  expect(reloaded.readTextDraft("ask")).toBe("When does the lease end?")
  expect(reloaded.readTextDraft("request")).toBe(
    "Remind me to call the plumber"
  )
})

test("an emptied box and an ended session leave nothing behind", () => {
  saveTextDraft("ask", "When does the lease end?")
  saveTextDraft("ask", "")
  saveTextDraft("request", "Remind me to call the plumber")
  clearUserCaches()
  expect(readTextDraft("request")).toBe("")
  expect(window.sessionStorage.length).toBe(0)
})

test("blocked storage still keeps the words while the page is open", () => {
  const blocked = () => {
    throw new DOMException("blocked", "SecurityError")
  }
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked)
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked)
  expect(readTextDraft("request")).toBe("")
  saveTextDraft("ask", "When does the lease end?")
  expect(readTextDraft("ask")).toBe("When does the lease end?")
})
