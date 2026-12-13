import { describe, expect, test } from "vitest"
import { validateCoreApiUploadList, validateCoreApiUploadResult } from "."

// Synthetic payloads only: invented names, ids and amounts.
const sha = "b".repeat(64)
const document = {
  sha256: sha,
  name: "statement-example.pdf",
  source: "upload",
  sourceRef: sha,
  mime: "application/pdf",
  type: null,
  typeSource: null,
  entity: { id: "ent-1", kind: "personal", name: "Test Owner", tag: "ME" },
  ingestedAt: "2030-01-02T03:04:05.000Z",
  occurredAt: null,
  keyFacts: [],
}
const indexed = {
  sha256: sha,
  name: "statement-example.pdf",
  mime: "application/pdf",
  state: "indexed",
  reason: null,
  document,
}
const failed = {
  sha256: "c".repeat(64),
  name: "scan-example.png",
  mime: "image/png",
  state: "failed",
  reason: "ocr_unavailable",
  document: null,
}

describe("upload result schema", () => {
  test("an indexed file carries its stored document and no reason", () => {
    expect(validateCoreApiUploadResult(indexed).ok).toBe(true)
  })

  test("a failed file names its reason and carries no document", () => {
    expect(validateCoreApiUploadResult(failed).ok).toBe(true)
    expect(
      validateCoreApiUploadResult({ ...failed, reason: "unreadable" }).ok
    ).toBe(true)
  })

  test("an indexed file without its document is rejected", () => {
    expect(validateCoreApiUploadResult({ ...indexed, document: null }).ok).toBe(
      false
    )
  })

  test("a failed file that carries a document is rejected", () => {
    expect(validateCoreApiUploadResult({ ...failed, document }).ok).toBe(false)
  })

  test("an indexed file with a reason is rejected", () => {
    expect(
      validateCoreApiUploadResult({ ...indexed, reason: "unreadable" }).ok
    ).toBe(false)
  })

  test("a failed file with an unknown reason is rejected", () => {
    expect(
      validateCoreApiUploadResult({ ...failed, reason: "encrypted" }).ok
    ).toBe(false)
  })

  test("a state outside indexed and failed is rejected", () => {
    expect(
      validateCoreApiUploadResult({ ...indexed, state: "parsing" }).ok
    ).toBe(false)
  })

  test("an uppercase sha256 is rejected", () => {
    expect(
      validateCoreApiUploadResult({ ...indexed, sha256: "B".repeat(64) }).ok
    ).toBe(false)
  })

  test("an extra field is rejected", () => {
    expect(
      validateCoreApiUploadResult({ ...failed, collectionId: "col-1" }).ok
    ).toBe(false)
  })
})

describe("upload list schema", () => {
  test("a batch of mixed outcomes is valid", () => {
    expect(validateCoreApiUploadList({ uploads: [indexed, failed] }).ok).toBe(
      true
    )
  })

  test("a list with an invalid entry is rejected", () => {
    expect(
      validateCoreApiUploadList({
        uploads: [indexed, { ...failed, state: "x" }],
      }).ok
    ).toBe(false)
  })

  test("a list without the uploads key is rejected", () => {
    expect(validateCoreApiUploadList([indexed]).ok).toBe(false)
  })
})
