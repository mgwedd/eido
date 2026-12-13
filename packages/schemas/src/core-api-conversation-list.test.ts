import { describe, expect, test } from "vitest"
import { validateCoreApiConversationList } from "."

// Synthetic thread ids, titles and timestamps only.
const thread = {
  id: "conv-1",
  createdAt: "2030-01-02T03:04:05.000Z",
  lastActivityAt: "2030-01-02T04:00:00.000Z",
  collectionId: null,
  title: null,
}

describe("conversation list schema", () => {
  test("an empty list on the last page is valid", () => {
    expect(
      validateCoreApiConversationList({ conversations: [], nextOffset: null })
        .ok
    ).toBe(true)
  })

  test("a thread bound to a collection is valid", () => {
    expect(
      validateCoreApiConversationList({
        conversations: [{ ...thread, collectionId: "col-1" }],
        nextOffset: 50,
      }).ok
    ).toBe(true)
  })

  test("a thread with no collection binding (null) is valid", () => {
    expect(
      validateCoreApiConversationList({
        conversations: [thread],
        nextOffset: null,
      }).ok
    ).toBe(true)
  })

  test("a titled thread is valid, and an untitled one (null) is valid", () => {
    expect(
      validateCoreApiConversationList({
        conversations: [{ ...thread, title: "Lease deposit" }],
        nextOffset: null,
      }).ok
    ).toBe(true)
  })

  test("a thread missing collectionId is rejected", () => {
    const withoutBinding = Object.fromEntries(
      Object.entries(thread).filter(([key]) => key !== "collectionId")
    )
    expect(
      validateCoreApiConversationList({
        conversations: [withoutBinding],
        nextOffset: null,
      }).ok
    ).toBe(false)
  })

  test("a thread missing title is rejected", () => {
    const withoutTitle = Object.fromEntries(
      Object.entries(thread).filter(([key]) => key !== "title")
    )
    expect(
      validateCoreApiConversationList({
        conversations: [withoutTitle],
        nextOffset: null,
      }).ok
    ).toBe(false)
  })

  test("an empty title is rejected, so a blank label cannot pass for a title", () => {
    expect(
      validateCoreApiConversationList({
        conversations: [{ ...thread, title: "" }],
        nextOffset: null,
      }).ok
    ).toBe(false)
  })

  test("a next offset of zero is rejected, because it would repeat the first page", () => {
    expect(
      validateCoreApiConversationList({ conversations: [], nextOffset: 0 }).ok
    ).toBe(false)
  })

  test("an extra field on a thread is rejected", () => {
    expect(
      validateCoreApiConversationList({
        conversations: [{ ...thread, preview: "Lease" }],
        nextOffset: null,
      }).ok
    ).toBe(false)
  })
})
