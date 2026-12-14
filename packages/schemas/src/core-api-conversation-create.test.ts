import { describe, expect, test } from "vitest"
import { validateCoreApiConversationCreate } from "."

// Synthetic collection ids and titles only.
describe("conversation create schema", () => {
  test("an empty body starts an unbound, untitled thread", () => {
    expect(validateCoreApiConversationCreate({}).ok).toBe(true)
  })

  test("a collection and a title are accepted", () => {
    expect(
      validateCoreApiConversationCreate({
        collectionId: "col-1",
        title: "Lease deposit",
      }).ok
    ).toBe(true)
  })

  test("a blank collection id is rejected, so a thread cannot bind to nothing", () => {
    expect(validateCoreApiConversationCreate({ collectionId: "  " }).ok).toBe(
      false
    )
  })

  test("a null collection id is rejected; omitting it is how a thread stays unbound", () => {
    expect(validateCoreApiConversationCreate({ collectionId: null }).ok).toBe(
      false
    )
  })

  test("a title over 200 characters is rejected, since the list schema caps it there", () => {
    expect(
      validateCoreApiConversationCreate({ title: "x".repeat(201) }).ok
    ).toBe(false)
  })

  test("an extra field is rejected", () => {
    expect(validateCoreApiConversationCreate({ id: "conv-1" }).ok).toBe(false)
  })
})
