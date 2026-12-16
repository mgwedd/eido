import { afterEach, describe, expect, test, vi } from "vitest"
import {
  addDocuments,
  createCollection,
  documentCount,
  loadCollections,
  startThread,
} from "../lib/collections"
import { stubCollectionsCore } from "./collections-harness"
import {
  LEASE_SHA,
  ROOF_ID,
  TAXES_ID,
  THREAD_ID,
  createdCollection,
  existingCollections,
} from "./fixtures/collections"

afterEach(() => {
  vi.unstubAllGlobals()
})

const signal = () => new AbortController().signal

describe("documentCount", () => {
  test("says document for one and documents otherwise", () => {
    expect(documentCount(1)).toBe("1 document")
    expect(documentCount(0)).toBe("0 documents")
    expect(documentCount(3)).toBe("3 documents")
  })
})

describe("loadCollections", () => {
  test("returns the collections core lists", async () => {
    stubCollectionsCore()
    expect(await loadCollections(signal())).toEqual(existingCollections)
  })

  test("returns an empty list when there are none", async () => {
    stubCollectionsCore({ list: "empty" })
    expect(await loadCollections(signal())).toEqual([])
  })

  test("returns null on a server error", async () => {
    stubCollectionsCore({ list: "fail" })
    expect(await loadCollections(signal())).toBeNull()
  })

  test("returns null when the answer is not a collection list", async () => {
    stubCollectionsCore({ list: "malformed" })
    expect(await loadCollections(signal())).toBeNull()
  })

  test("returns null when the request itself fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("network")))
    )
    expect(await loadCollections(signal())).toBeNull()
  })
})

describe("createCollection", () => {
  test("posts the name and returns the created collection", async () => {
    const core = stubCollectionsCore()
    const result = await createCollection("Rental taxes")
    expect(result).toEqual({
      status: "created",
      collection: createdCollection("Rental taxes"),
    })
    expect(core.calls).toEqual([
      {
        method: "POST",
        url: "/api/core/collections",
        body: { name: "Rental taxes" },
      },
    ])
  })

  test("reports a duplicate name as name_taken", async () => {
    stubCollectionsCore({ create: "taken" })
    expect(await createCollection("Rental taxes")).toEqual({
      status: "name_taken",
    })
  })

  test("reports a server error as failed", async () => {
    stubCollectionsCore({ create: "fail" })
    expect(await createCollection("Rental taxes")).toEqual({ status: "failed" })
  })

  test("reports a created answer that is not a collection as failed", async () => {
    stubCollectionsCore({ create: "malformed" })
    expect(await createCollection("Rental taxes")).toEqual({ status: "failed" })
  })

  test("reports a network error as failed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("network")))
    )
    expect(await createCollection("Rental taxes")).toEqual({ status: "failed" })
  })
})

describe("addDocuments", () => {
  test("puts the hashes on the collection's members route", async () => {
    const core = stubCollectionsCore()
    expect(await addDocuments(TAXES_ID, [LEASE_SHA])).toBe(true)
    expect(core.calls).toEqual([
      {
        method: "PUT",
        url: `/api/core/collections/${TAXES_ID}/members`,
        body: { sha256s: [LEASE_SHA] },
      },
    ])
  })

  test("splits more than 200 documents over requests core accepts", async () => {
    const core = stubCollectionsCore()
    const hashes = Array.from({ length: 450 }, (_, index) =>
      index.toString(16).padStart(64, "0")
    )
    expect(await addDocuments(ROOF_ID, hashes)).toBe(true)
    expect(
      core.calls.map(
        (call) => (call.body as { sha256s: string[] }).sha256s.length
      )
    ).toEqual([200, 200, 50])
  })

  test("stops at the first refused request", async () => {
    const core = stubCollectionsCore({ members: "fail" })
    const hashes = Array.from({ length: 450 }, (_, index) =>
      index.toString(16).padStart(64, "0")
    )
    expect(await addDocuments(ROOF_ID, hashes)).toBe(false)
    expect(core.calls).toHaveLength(1)
  })

  test("reports a network error as false", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("network")))
    )
    expect(await addDocuments(ROOF_ID, [LEASE_SHA])).toBe(false)
  })
})

describe("startThread", () => {
  test("binds a thread to the collection and returns its id", async () => {
    const core = stubCollectionsCore()
    expect(await startThread(TAXES_ID, "Rental taxes")).toBe(THREAD_ID)
    expect(core.calls).toEqual([
      {
        method: "POST",
        url: "/api/core/conversations",
        body: { collectionId: TAXES_ID, title: "Rental taxes" },
      },
    ])
  })

  test("returns null on a server error", async () => {
    stubCollectionsCore({ thread: "fail" })
    expect(await startThread(TAXES_ID, "Rental taxes")).toBeNull()
  })

  test("returns null when the answer is not a thread", async () => {
    stubCollectionsCore({ thread: "malformed" })
    expect(await startThread(TAXES_ID, "Rental taxes")).toBeNull()
  })

  test("returns null on a network error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("network")))
    )
    expect(await startThread(TAXES_ID, "Rental taxes")).toBeNull()
  })
})
