// Synthetic fixtures for the Documents upload states. Imported by tests only; never by app code
// (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
import type { CoreApiEntity, CoreApiUploadResult } from "@eido/schemas"

const PERSONAL_ID = "11111111-1111-4111-8111-111111111111"
const PROPERTY_ID = "22222222-2222-4222-8222-222222222222"

const uploadEntities: CoreApiEntity[] = [
  {
    id: PERSONAL_ID,
    kind: "personal",
    name: "Personal",
    tag: "personal",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: PROPERTY_ID,
    kind: "property",
    name: "Rental",
    tag: "rental",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
]

const SHA = "a".repeat(64)

/** What core answers for a file it parsed into the Rental entity. */
const indexedResult: CoreApiUploadResult = {
  sha256: SHA,
  name: "lease.pdf",
  mime: "application/pdf",
  state: "indexed",
  reason: null,
  document: {
    sha256: SHA,
    name: "lease.pdf",
    source: "upload",
    sourceRef: "lease.pdf",
    type: null,
    entity: {
      id: PROPERTY_ID,
      kind: "property",
      name: "Rental",
      tag: "rental",
    },
    ingestedAt: "2026-10-18T08:30:00.000Z",
    occurredAt: null,
    mime: "application/pdf",
    typeSource: null,
    keyFacts: [],
  },
}

const failedResult = (
  reason: "ocr_unavailable" | "unreadable"
): CoreApiUploadResult => ({
  sha256: SHA,
  name: "scan.png",
  mime: "image/png",
  state: "failed",
  reason,
  document: null,
})

const coreError = (code: string, message: string) => ({
  error: { code, message },
})

export {
  PERSONAL_ID,
  PROPERTY_ID,
  SHA,
  coreError,
  failedResult,
  indexedResult,
  uploadEntities,
}
