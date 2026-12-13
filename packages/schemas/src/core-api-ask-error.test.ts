import { describe, expect, test } from "vitest"
import { validateCoreApiAskRequest, validateCoreApiError } from "."

describe("ask request conversationId", () => {
  test("a question without a conversation starts a new thread", () => {
    expect(
      validateCoreApiAskRequest({ question: "When is the lease up?" }).ok
    ).toBe(true)
  })

  test("a question that continues a thread is accepted", () => {
    expect(
      validateCoreApiAskRequest({
        question: "And the deposit?",
        conversationId: "conv-1",
      }).ok
    ).toBe(true)
  })

  test("an empty conversationId is rejected", () => {
    expect(
      validateCoreApiAskRequest({ question: "x", conversationId: "" }).ok
    ).toBe(false)
  })

  test("a conversationId that is only whitespace is rejected", () => {
    expect(
      validateCoreApiAskRequest({ question: "x", conversationId: "  " }).ok
    ).toBe(false)
  })

  test("a null conversationId is rejected, because omission is the only way to start a thread", () => {
    expect(
      validateCoreApiAskRequest({ question: "x", conversationId: null }).ok
    ).toBe(false)
  })
})

describe("core API error codes for uploads and entities", () => {
  test("entity_required and unsupported_format are accepted", () => {
    for (const code of ["entity_required", "unsupported_format"]) {
      expect(validateCoreApiError({ error: { code, message: "x" } }).ok).toBe(
        true
      )
    }
  })

  test("a near-miss spelling is rejected", () => {
    expect(
      validateCoreApiError({
        error: { code: "unsupported_file", message: "x" },
      }).ok
    ).toBe(false)
  })
})
