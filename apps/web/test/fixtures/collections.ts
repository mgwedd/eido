// Synthetic fixtures for the Documents collect states. Imported by tests only; never by app code
// (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
import type { CoreApiCollection } from "@eido/schemas"

const LEASE_SHA = "a".repeat(64)
const RECEIPT_SHA = "b".repeat(64)
const QUOTE_SHA = "c".repeat(64)

const TAXES_ID = "33333333-3333-4333-8333-333333333333"
const ROOF_ID = "44444444-4444-4444-8444-444444444444"
const THREAD_ID = "55555555-5555-4555-8555-555555555555"

const existingCollections: CoreApiCollection[] = [
  {
    id: TAXES_ID,
    name: "Rental taxes",
    documentCount: 14,
    createdAt: "2026-10-12T09:00:00.000Z",
  },
  {
    id: ROOF_ID,
    name: "Roof repair",
    documentCount: 1,
    createdAt: "2026-11-03T15:30:00.000Z",
  },
]

/** What core answers when a collection is created. */
const createdCollection = (name: string): CoreApiCollection => ({
  id: TAXES_ID,
  name,
  documentCount: 0,
  createdAt: "2026-12-01T10:00:00.000Z",
})

/** What core answers when a thread is started on a collection. */
const startedThread = (collectionId: string, title: string) => ({
  id: THREAD_ID,
  createdAt: "2026-12-01T10:00:01.000Z",
  lastActivityAt: "2026-12-01T10:00:01.000Z",
  collectionId,
  title,
})

export {
  LEASE_SHA,
  QUOTE_SHA,
  RECEIPT_SHA,
  ROOF_ID,
  TAXES_ID,
  THREAD_ID,
  createdCollection,
  existingCollections,
  startedThread,
}
