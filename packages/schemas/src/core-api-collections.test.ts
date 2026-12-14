import { describe, expect, test } from "vitest"
import {
  validateCoreApiCollection,
  validateCoreApiCollectionList,
  validateCoreApiCollectionMembersRequest,
  validateCoreApiCollectionRequest,
  validateCoreApiCollectionUpdate,
} from "."

// Synthetic collection: an invented name and timestamp.
const collection = {
  id: "col-1",
  name: "Lease file",
  documentCount: 3,
  createdAt: "2030-01-02T03:04:05.000Z",
}

describe("collection schema", () => {
  test("a collection with members is valid", () => {
    expect(validateCoreApiCollection(collection).ok).toBe(true)
  })

  test("an empty collection (zero documents) is valid", () => {
    expect(
      validateCoreApiCollection({ ...collection, documentCount: 0 }).ok
    ).toBe(true)
  })

  test("a negative document count is rejected", () => {
    expect(
      validateCoreApiCollection({ ...collection, documentCount: -1 }).ok
    ).toBe(false)
  })

  test("a fractional document count is rejected", () => {
    expect(
      validateCoreApiCollection({ ...collection, documentCount: 1.5 }).ok
    ).toBe(false)
  })

  test("a whitespace-only name is rejected", () => {
    expect(validateCoreApiCollection({ ...collection, name: "   " }).ok).toBe(
      false
    )
  })

  test("a missing createdAt is rejected", () => {
    const withoutCreatedAt = Object.fromEntries(
      Object.entries(collection).filter(([key]) => key !== "createdAt")
    )
    expect(validateCoreApiCollection(withoutCreatedAt).ok).toBe(false)
  })
})

describe("collection list schema", () => {
  test("an empty list is valid", () => {
    expect(validateCoreApiCollectionList({ collections: [] }).ok).toBe(true)
  })

  test("a list with a malformed collection is rejected", () => {
    expect(
      validateCoreApiCollectionList({
        collections: [{ ...collection, documentCount: "three" }],
      }).ok
    ).toBe(false)
  })
})

describe("collection request schema", () => {
  test("a name is accepted", () => {
    expect(validateCoreApiCollectionRequest({ name: "Lease file" }).ok).toBe(
      true
    )
  })

  test("an empty name is rejected", () => {
    expect(validateCoreApiCollectionRequest({ name: "" }).ok).toBe(false)
  })

  test("a name over 100 characters is rejected", () => {
    expect(validateCoreApiCollectionRequest({ name: "x".repeat(101) }).ok).toBe(
      false
    )
  })

  test("an extra field is rejected", () => {
    expect(
      validateCoreApiCollectionRequest({ name: "Lease file", id: "col-1" }).ok
    ).toBe(false)
  })
})

describe("collection members request schema", () => {
  const sha = "d".repeat(64)

  test("one document sha256 is accepted", () => {
    expect(validateCoreApiCollectionMembersRequest({ sha256s: [sha] }).ok).toBe(
      true
    )
  })

  test("an empty list is rejected", () => {
    expect(validateCoreApiCollectionMembersRequest({ sha256s: [] }).ok).toBe(
      false
    )
  })

  test("a malformed sha256 is rejected", () => {
    expect(
      validateCoreApiCollectionMembersRequest({ sha256s: ["not-a-hash"] }).ok
    ).toBe(false)
  })

  test("a list of exactly 200 documents is valid", () => {
    expect(
      validateCoreApiCollectionMembersRequest({
        sha256s: Array.from({ length: 200 }, () => sha),
      }).ok
    ).toBe(true)
  })

  test("a list over 200 documents is rejected", () => {
    const many = Array.from({ length: 201 }, () => sha)
    expect(validateCoreApiCollectionMembersRequest({ sha256s: many }).ok).toBe(
      false
    )
  })
})

describe("collection update schema", () => {
  test("a rename, an archive and a restore are valid", () => {
    expect(validateCoreApiCollectionUpdate({ name: "Taxes" }).ok).toBe(true)
    expect(validateCoreApiCollectionUpdate({ archived: true }).ok).toBe(true)
    expect(
      validateCoreApiCollectionUpdate({ name: "Taxes", archived: false }).ok
    ).toBe(true)
  })

  test("a blank name and an unknown field are rejected", () => {
    expect(validateCoreApiCollectionUpdate({ name: "   " }).ok).toBe(false)
    expect(validateCoreApiCollectionUpdate({ id: "x" }).ok).toBe(false)
  })

  test("archived must be a boolean", () => {
    expect(validateCoreApiCollectionUpdate({ archived: "yes" }).ok).toBe(false)
  })
})
