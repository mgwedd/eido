import { afterEach, describe, expect, test, vi } from "vitest"
import {
  addDocuments,
  archiveCollection,
  createCollection,
  documentCount,
  loadCollections,
  loadMembers,
  removeDocument,
  renameCollection,
  startThread,
} from "../lib/collections"
import { stubCollectionsCore } from "./collections-harness"
import {
  LEASE_SHA,
  QUOTE_SHA,
  ROOF_ID,
  TAXES_ID,
  THREAD_ID,
  createdCollection,
  existingCollections,
  taxesMembers,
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

const offline = () =>
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new TypeError("network")))
  )

describe("renameCollection", () => {
  test("patches the name and returns the renamed collection", async () => {
    const core = stubCollectionsCore()
    expect(await renameCollection(TAXES_ID, "Studio receipts")).toEqual({
      status: "renamed",
      collection: { ...existingCollections[0], name: "Studio receipts" },
    })
    expect(core.calls).toEqual([
      {
        method: "PATCH",
        url: `/api/core/collections/${TAXES_ID}`,
        body: { name: "Studio receipts" },
      },
    ])
  })

  test("reports a duplicate name as name_taken", async () => {
    stubCollectionsCore({ rename: "taken" })
    expect(await renameCollection(TAXES_ID, "Roof repair")).toEqual({
      status: "name_taken",
    })
  })

  test("reports a server error as failed", async () => {
    stubCollectionsCore({ rename: "fail" })
    expect(await renameCollection(TAXES_ID, "Roof repair")).toEqual({
      status: "failed",
    })
  })

  test("reports an answer that is not a collection as failed", async () => {
    stubCollectionsCore({ rename: "malformed" })
    expect(await renameCollection(TAXES_ID, "Roof repair")).toEqual({
      status: "failed",
    })
  })

  test("reports a network error as failed", async () => {
    offline()
    expect(await renameCollection(TAXES_ID, "Roof repair")).toEqual({
      status: "failed",
    })
  })
})

describe("archiveCollection", () => {
  test("patches archived: true", async () => {
    const core = stubCollectionsCore()
    expect(await archiveCollection(TAXES_ID)).toBe(true)
    expect(core.calls).toEqual([
      {
        method: "PATCH",
        url: `/api/core/collections/${TAXES_ID}`,
        body: { archived: true },
      },
    ])
  })

  test("returns false on a server error", async () => {
    stubCollectionsCore({ archive: "fail" })
    expect(await archiveCollection(TAXES_ID)).toBe(false)
  })

  test("returns false on a network error", async () => {
    offline()
    expect(await archiveCollection(TAXES_ID)).toBe(false)
  })
})

describe("removeDocument", () => {
  test("deletes the hash from the members and returns the updated collection", async () => {
    const core = stubCollectionsCore()
    expect(await removeDocument(TAXES_ID, QUOTE_SHA)).toEqual({
      ...existingCollections[0],
      documentCount: existingCollections[0]!.documentCount - 1,
    })
    expect(core.calls).toEqual([
      {
        method: "DELETE",
        url: `/api/core/collections/${TAXES_ID}/members`,
        body: { sha256s: [QUOTE_SHA] },
      },
    ])
  })

  test("returns null on a server error", async () => {
    stubCollectionsCore({ remove: "fail" })
    expect(await removeDocument(TAXES_ID, QUOTE_SHA)).toBeNull()
  })

  test("returns null when the answer is not a collection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(Response.json({ id: 7 })))
    )
    expect(await removeDocument(TAXES_ID, QUOTE_SHA)).toBeNull()
  })

  test("returns null on a network error", async () => {
    offline()
    expect(await removeDocument(TAXES_ID, QUOTE_SHA)).toBeNull()
  })
})

describe("loadMembers", () => {
  test("returns the collection's documents", async () => {
    const core = stubCollectionsCore()
    expect(await loadMembers(TAXES_ID, signal())).toEqual(taxesMembers)
    expect(core.calls.map((call) => call.url)).toEqual([
      `/api/core/documents?collection=${TAXES_ID}&limit=200&offset=0`,
    ])
  })

  test("follows nextOffset until the last page", async () => {
    const core = stubCollectionsCore({ documents: "paged" })
    expect(await loadMembers(TAXES_ID, signal())).toEqual(taxesMembers)
    expect(core.calls.map((call) => call.url)).toEqual([
      `/api/core/documents?collection=${TAXES_ID}&limit=200&offset=0`,
      `/api/core/documents?collection=${TAXES_ID}&limit=200&offset=2`,
    ])
  })

  test("returns an empty list for an empty collection", async () => {
    stubCollectionsCore({ documents: "empty" })
    expect(await loadMembers(TAXES_ID, signal())).toEqual([])
  })

  test("returns null on a server error", async () => {
    stubCollectionsCore({ documents: "fail" })
    expect(await loadMembers(TAXES_ID, signal())).toBeNull()
  })

  test("returns null when the answer is not a document list", async () => {
    stubCollectionsCore({ documents: "malformed" })
    expect(await loadMembers(TAXES_ID, signal())).toBeNull()
  })

  test("returns null on a network error", async () => {
    offline()
    expect(await loadMembers(TAXES_ID, signal())).toBeNull()
  })
})
