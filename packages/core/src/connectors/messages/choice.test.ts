import { describe, expect, it } from "vitest"
import { createMessagesChoice } from "./choice"

const A = "a".repeat(64)
const B = "b".repeat(64)

describe("whether the texts are those of what is open", () => {
  it("invariant: is no before both are known, and whenever the two differ", () => {
    const choice = createMessagesChoice(() => undefined)
    expect(choice.current()).toBe(false)
    choice.synced(A)
    expect(choice.current()).toBe(false)
    choice.heard(A)
    expect(choice.current()).toBe(true)
    // The owner closed or opened something, and no sync ran since.
    choice.heard(B)
    expect(choice.current()).toBe(false)
    choice.synced(B)
    expect(choice.current()).toBe(true)
    // The choice does not verify.
    choice.heard(undefined)
    expect(choice.current()).toBe(false)
    choice.heard(B)
    expect(choice.current()).toBe(true)
    // A sync began under another one, and did not end.
    choice.synced(undefined)
    expect(choice.current()).toBe(false)
  })

  it("tells which choice they are of, whatever was heard since", () => {
    const choice = createMessagesChoice(() => undefined)
    choice.heard(A)
    expect(choice.isOf(A)).toBe(false)
    choice.synced(A)
    choice.heard(B)
    expect(choice.isOf(A)).toBe(true)
    expect(choice.isOf(B)).toBe(false)
    choice.synced(undefined)
    expect(choice.isOf(A)).toBe(false)
  })

  it("does not take two that are unknown for one", () => {
    const choice = createMessagesChoice(() => undefined)
    choice.heard(undefined)
    choice.synced(undefined)
    expect(choice.current()).toBe(false)
  })

  it("asks for a sync once for each choice the texts are not of", () => {
    let syncs = 0
    const choice = createMessagesChoice(() => {
      syncs += 1
    })
    choice.synced(A)
    choice.heard(A)
    expect(syncs).toBe(0)
    choice.heard(B)
    choice.heard(B)
    expect(syncs).toBe(1)
    choice.heard(undefined)
    expect(syncs).toBe(1)
    choice.heard(A)
    expect(syncs).toBe(1)
  })
})
