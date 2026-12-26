// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  clearMessagesDraft,
  readMessagesDraft,
  saveMessagesDraft,
} from "@/lib/messages-draft"
import { pendingDraft, ruleDraft } from "./fixtures/messages"

afterEach(() => {
  clearMessagesDraft()
  vi.restoreAllMocks()
  window.sessionStorage.clear()
})

describe("the kept Messages list", () => {
  test("holds nothing until a list is saved", () => {
    expect(readMessagesDraft()).toBeUndefined()
  })

  test("reads back the list that was saved", () => {
    saveMessagesDraft(pendingDraft)
    expect(readMessagesDraft()).toEqual(pendingDraft)
  })

  test("survives a reload of the tab, which keeps session storage only", () => {
    saveMessagesDraft(pendingDraft)
    expect(window.sessionStorage.getItem("eido.messages.draft")).toBe(
      '{"conversations":["chat-sam","chat-trip","chat-sample"]}'
    )
  })

  test("the rule and its exceptions survive a reload too", () => {
    window.sessionStorage.setItem(
      "eido.messages.draft",
      '{"conversations":["chat-trip"],"everyoneWrittenTo":true,"except":["chat-friend"]}'
    )
    expect(readMessagesDraft()).toEqual(ruleDraft)
  })

  test("clearing forgets the list in both places", () => {
    saveMessagesDraft(pendingDraft)
    clearMessagesDraft()
    expect(readMessagesDraft()).toBeUndefined()
    expect(window.sessionStorage.getItem("eido.messages.draft")).toBeNull()
  })

  test("stored text that is not a list is ignored", () => {
    window.sessionStorage.setItem(
      "eido.messages.draft",
      '{"conversations":"chat-0001"}'
    )
    expect(readMessagesDraft()).toBeUndefined()
  })

  test("stored text that is not JSON is ignored", () => {
    window.sessionStorage.setItem("eido.messages.draft", "{")
    expect(readMessagesDraft()).toBeUndefined()
  })

  test("blocked storage still carries the list to the review in this page", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    saveMessagesDraft(pendingDraft)
    expect(readMessagesDraft()).toEqual(pendingDraft)
    clearMessagesDraft()
    expect(readMessagesDraft()).toBeUndefined()
  })
})
