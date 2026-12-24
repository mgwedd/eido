import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  MAX_UPLOAD_BYTES,
  outcomeOf,
  rowDisplay,
  uploadFile,
  type UploadCallbacks,
} from "../lib/uploads"
import { FakeXhr } from "./fake-xhr"
import {
  PROPERTY_ID,
  SHA,
  coreError,
  failedResult,
  indexedResult,
} from "./fixtures/uploads"

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function callbacks() {
  const onProgress = vi.fn<UploadCallbacks["onProgress"]>()
  const onSent = vi.fn<UploadCallbacks["onSent"]>()
  return { onProgress, onSent }
}

beforeEach(() => {
  FakeXhr.install()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("outcomeOf", () => {
  test("201 with an indexed document is a parsed file named for its entity", () => {
    expect(outcomeOf({ status: 201, body: indexedResult })).toEqual({
      kind: "parsed",
      sha256: SHA,
      entityName: "Rental",
    })
  })

  test("200 with an indexed document is a duplicate", () => {
    expect(outcomeOf({ status: 200, body: indexedResult })).toEqual({
      kind: "duplicate",
      sha256: SHA,
      entityName: "Rental",
    })
  })

  test("a failed file keeps core's reason", () => {
    expect(
      outcomeOf({ status: 200, body: failedResult("ocr_unavailable") })
    ).toEqual({ kind: "failed", reason: "ocr_unavailable" })
    expect(
      outcomeOf({ status: 200, body: failedResult("unreadable") })
    ).toEqual({ kind: "failed", reason: "unreadable" })
  })

  test("a 2xx body that is not an upload result is an error", () => {
    expect(outcomeOf({ status: 201, body: { hello: "world" } })).toEqual({
      kind: "error",
    })
  })

  test("415 unsupported_format is unsupported; other 415 codes are errors", () => {
    expect(
      outcomeOf({
        status: 415,
        body: coreError("unsupported_format", "no"),
      })
    ).toEqual({ kind: "unsupported" })
    expect(
      outcomeOf({
        status: 415,
        body: coreError("unsupported_media_type", "no"),
      })
    ).toEqual({ kind: "error" })
  })

  test("413 is too large", () => {
    expect(
      outcomeOf({ status: 413, body: coreError("payload_too_large", "big") })
    ).toEqual({ kind: "too_large" })
  })

  test("422 entity_required needs an entity; other 422 codes are errors", () => {
    expect(
      outcomeOf({ status: 422, body: coreError("entity_required", "pick") })
    ).toEqual({ kind: "needs_entity" })
    expect(
      outcomeOf({ status: 422, body: coreError("invalid", "bad") })
    ).toEqual({ kind: "error" })
  })

  test("a 500 with no body is an error", () => {
    expect(outcomeOf({ status: 500, body: null })).toEqual({ kind: "error" })
  })
})

describe("uploadFile", () => {
  const pdf = () => new File(["%PDF"], "lease one.pdf")

  test("posts the raw file to /uploads with its name and entity", async () => {
    const file = pdf()
    const handle = uploadFile(file, PROPERTY_ID, callbacks())
    const xhr = FakeXhr.last()
    expect(xhr.method).toBe("POST")
    expect(xhr.url).toBe(
      `/api/core/uploads?name=lease+one.pdf&entity=${PROPERTY_ID}`
    )
    expect(xhr.headers.get("content-type")).toBe("application/octet-stream")
    expect(xhr.sent).toBe(file)
    xhr.respond(201, indexedResult)
    expect(await handle.done).toEqual({
      kind: "parsed",
      sha256: SHA,
      entityName: "Rental",
    })
  })

  test("leaves the entity out when none is chosen", () => {
    uploadFile(pdf(), null, callbacks())
    expect(FakeXhr.last().url).toBe("/api/core/uploads?name=lease+one.pdf")
  })

  test("reports whole-percent progress, then that the body was sent", () => {
    const cb = callbacks()
    uploadFile(pdf(), null, cb)
    const xhr = FakeXhr.last()
    xhr.progress(1, 3)
    xhr.progress(3, 3)
    xhr.sentAll()
    expect(cb.onProgress.mock.calls).toEqual([[33], [100]])
    expect(cb.onSent).toHaveBeenCalledTimes(1)
  })

  test("a file over 25 MiB is too large and sends nothing", async () => {
    const big = new File(["x"], "big.pdf")
    Object.defineProperty(big, "size", { value: MAX_UPLOAD_BYTES + 1 })
    const handle = uploadFile(big, null, callbacks())
    expect(await handle.done).toEqual({ kind: "too_large" })
    expect(FakeXhr.instances).toHaveLength(0)
  })

  test("a file of exactly 25 MiB is sent", () => {
    const edge = new File(["x"], "edge.pdf")
    Object.defineProperty(edge, "size", { value: MAX_UPLOAD_BYTES })
    uploadFile(edge, null, callbacks())
    expect(FakeXhr.instances).toHaveLength(1)
  })

  test("cancel aborts the request and settles as cancelled", async () => {
    const handle = uploadFile(pdf(), null, callbacks())
    handle.cancel()
    expect(FakeXhr.last().aborted).toBe(true)
    expect(await handle.done).toEqual({ kind: "cancelled" })
  })

  test("a network failure is an error", async () => {
    const handle = uploadFile(pdf(), null, callbacks())
    FakeXhr.last().fail()
    expect(await handle.done).toEqual({ kind: "error" })
  })

  test("a 401 refreshes the role once and retries the upload", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 204 }))
    )
    vi.stubGlobal("fetch", fetchMock)
    const handle = uploadFile(pdf(), null, callbacks())
    FakeXhr.last().respond(401, coreError("unauthenticated", "sign in"))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(FakeXhr.instances).toHaveLength(2)
    FakeXhr.last().respond(201, indexedResult)
    expect(await handle.done).toMatchObject({ kind: "parsed" })
  })

  test("a second 401 is an error, not another refresh", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 204 }))
    )
    vi.stubGlobal("fetch", fetchMock)
    const handle = uploadFile(pdf(), null, callbacks())
    FakeXhr.last().respond(401, coreError("unauthenticated", "sign in"))
    await flush()
    FakeXhr.last().respond(401, coreError("unauthenticated", "sign in"))
    expect(await handle.done).toEqual({ kind: "error" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(FakeXhr.instances).toHaveLength(2)
  })

  test("a failed refresh leaves the 401 as an error without retrying", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("network")))
    )
    const handle = uploadFile(pdf(), null, callbacks())
    FakeXhr.last().respond(401, coreError("unauthenticated", "sign in"))
    expect(await handle.done).toEqual({ kind: "error" })
    expect(FakeXhr.instances).toHaveLength(1)
  })

  test("cancelling while the role refreshes settles as cancelled and does not retry", async () => {
    let finishRefresh: (response: Response) => void = () => {}
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            finishRefresh = resolve
          })
      )
    )
    const handle = uploadFile(pdf(), null, callbacks())
    FakeXhr.last().respond(401, coreError("unauthenticated", "sign in"))
    await flush()
    handle.cancel()
    finishRefresh(new Response(null, { status: 204 }))
    expect(await handle.done).toEqual({ kind: "cancelled" })
    expect(FakeXhr.instances).toHaveLength(1)
  })
})

describe("rowDisplay", () => {
  const phases = [
    [
      { kind: "needs_entity" },
      "status",
      "No business chosen",
      "Needs a business",
    ],
    [
      { kind: "uploading", percent: 42 },
      "status",
      "Uploading · 42%",
      "Uploading",
    ],
    [{ kind: "parsing" }, "status", "Parsing", "Parsing"],
    [
      {
        kind: "settled",
        outcome: { kind: "parsed", sha256: SHA, entityName: "Rental" },
      },
      "status",
      "Rental",
      "Parsed",
    ],
    [
      {
        kind: "settled",
        outcome: { kind: "duplicate", sha256: SHA, entityName: "Rental" },
      },
      "status",
      "Already uploaded. It can still go in a collection.",
      "Duplicate",
    ],
    [
      {
        kind: "settled",
        outcome: { kind: "failed", reason: "ocr_unavailable" },
      },
      "alert",
      "Couldn't read this scan. Text recognition isn't available.",
      "Failed",
    ],
    [
      { kind: "settled", outcome: { kind: "failed", reason: "unreadable" } },
      "alert",
      "Couldn't read this file.",
      "Failed",
    ],
    [
      { kind: "settled", outcome: { kind: "unsupported" } },
      "alert",
      "This file type isn't supported.",
      "Unsupported",
    ],
    [
      { kind: "settled", outcome: { kind: "too_large" } },
      "alert",
      "Larger than 25 MB.",
      "Too large",
    ],
    [
      { kind: "settled", outcome: { kind: "error" } },
      "alert",
      "Couldn't upload this file.",
      "Failed",
    ],
  ] as const

  test.each(phases)("%j", (phase, role, message, chip) => {
    expect(rowDisplay(phase)).toMatchObject({
      role,
      message,
      chip: { label: chip },
    })
  })
})
