// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest"
import type { GateAccessValue } from "@eido/schemas"
import { keepAccessDraft, readAccessDraft } from "../lib/access/kept-draft"
import { clearUserCaches } from "../lib/clear-user-caches"
import { ACCESS_HASH, accessRules } from "./fixtures/access"

const KEY = "eido.access.draft"
const draft: GateAccessValue = {
  rules: accessRules({ dial: 4 }),
  replaces: ACCESS_HASH,
}
/** A reload starts the module over, and keeps session storage only. */
async function reloaded() {
  vi.resetModules()
  return (await import("../lib/access/kept-draft")).readAccessDraft()
}

afterEach(() => {
  vi.restoreAllMocks()
  clearUserCaches()
  window.sessionStorage.clear()
})

test("a reload of the tab finds the draft, until there is none", async () => {
  expect(readAccessDraft()).toBeUndefined()
  keepAccessDraft(draft)
  expect(readAccessDraft()).toEqual(draft)
  expect(await reloaded()).toEqual(draft)
  keepAccessDraft(undefined)
  expect(readAccessDraft()).toBeUndefined()
  expect(window.sessionStorage.getItem(KEY)).toBeNull()
})

test("signing out leaves nothing, and a session that ran out leaves it for the way back", () => {
  keepAccessDraft(draft)
  clearUserCaches({ keepWork: true })
  expect(readAccessDraft()).toEqual(draft)
  clearUserCaches()
  expect(readAccessDraft()).toBeUndefined()
  expect(window.sessionStorage.length).toBe(0)
})

test.each(["{", '{"rules":{},"replaces":"x"}', "null"])(
  "stored text that is no draft is ignored: %s",
  async (text) => {
    window.sessionStorage.setItem(KEY, text)
    expect(await reloaded()).toBeUndefined()
  }
)

test("blocked storage still keeps it while the page is open", () => {
  const blocked = () => {
    throw new DOMException("blocked", "SecurityError")
  }
  for (const name of ["setItem", "getItem", "removeItem"] as const)
    vi.spyOn(Storage.prototype, name).mockImplementation(blocked)
  keepAccessDraft(draft)
  expect(readAccessDraft()).toEqual(draft)
  keepAccessDraft(undefined)
  expect(readAccessDraft()).toBeUndefined()
})
