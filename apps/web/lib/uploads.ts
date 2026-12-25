import { CORE_ROLE_REFRESH_PATH } from "@/lib/auth/core-role-path"
import { tracedFetch } from "@/lib/traced-fetch"
import {
  newTraceId,
  TRACE_HEADER,
  validateCoreApiError,
  validateCoreApiUploadResult,
} from "@eido/schemas"

/** Core's per-file cap (25 MiB). A larger file is refused here without sending it. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024

const UPLOADS_URL = "/api/core/uploads"

/** What the owner sees for one file once its upload settles. */
export type UploadOutcome =
  | {
      kind: "parsed"
      sha256: string
      entityName: string
    }
  | { kind: "duplicate"; sha256: string; entityName: string }
  | { kind: "failed"; reason: "ocr_unavailable" | "unreadable" }
  | { kind: "unsupported" }
  | { kind: "too_large" }
  | { kind: "needs_entity" }
  | { kind: "cancelled" }
  | { kind: "error" }

export type UploadHandle = {
  /** Settles once with the file's outcome; never rejects. */
  done: Promise<UploadOutcome>
  /** Aborts the request. `done` then settles as `cancelled`. */
  cancel: () => void
}

export type UploadCallbacks = {
  /** Whole percent of the body sent, 0 to 100. */
  onProgress: (percent: number) => void
  /** The whole body has been sent and core is parsing it. */
  onSent: () => void
}

type Raw = {
  status: number
  body: unknown
}

type Attempt = { kind: "response"; raw: Raw } | { kind: "aborted" | "network" }

function uploadUrl(name: string, entityId: string | null): string {
  const params = new URLSearchParams({ name })
  if (entityId !== null) params.set("entity", entityId)
  return `${UPLOADS_URL}?${params.toString()}`
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

/** Sends `file` as the raw body (core takes no multipart) and reports progress as it goes. */
function send(
  file: File,
  url: string,
  callbacks: UploadCallbacks,
  register: (abort: () => void) => void
): Promise<Attempt> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest()
    register(() => xhr.abort())
    xhr.open("POST", url)
    xhr.setRequestHeader("Content-Type", "application/octet-stream")
    xhr.setRequestHeader(TRACE_HEADER, newTraceId())
    xhr.responseType = "text"
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable || event.total === 0) return
      callbacks.onProgress(
        Math.min(100, Math.floor((event.loaded / event.total) * 100))
      )
    }
    xhr.upload.onload = () => callbacks.onSent()
    xhr.onload = () =>
      resolve({
        kind: "response",
        raw: { status: xhr.status, body: parseBody(xhr.responseText) },
      })
    xhr.onerror = () => resolve({ kind: "network" })
    xhr.ontimeout = () => resolve({ kind: "network" })
    xhr.onabort = () => resolve({ kind: "aborted" })
    xhr.send(file)
  })
}

function errorCode(body: unknown): string | null {
  const parsed = validateCoreApiError(body)
  return parsed.ok ? parsed.value.error.code : null
}

/** Maps core's answer to what the row shows. Anything core did not promise is a plain error. */
export function outcomeOf(raw: Raw): UploadOutcome {
  if (raw.status === 200 || raw.status === 201) {
    const parsed = validateCoreApiUploadResult(raw.body)
    if (!parsed.ok) return { kind: "error" }
    const result = parsed.value
    if (result.state === "failed")
      return { kind: "failed", reason: result.reason }
    // 201 is a file core had not stored; 200 is the same bytes uploaded before.
    return {
      kind: raw.status === 201 ? "parsed" : "duplicate",
      sha256: result.sha256,
      entityName: result.document.entity.name,
    }
  }
  const code = errorCode(raw.body)
  if (raw.status === 415 && code === "unsupported_format")
    return { kind: "unsupported" }
  if (raw.status === 413) return { kind: "too_large" }
  if (raw.status === 422 && code === "entity_required")
    return { kind: "needs_entity" }
  return { kind: "error" }
}

/** Whether core refused for want of a role assertion (the cookie lapsed): worth one refresh. */
function isUnauthenticated(raw: Raw): boolean {
  return raw.status === 401 && errorCode(raw.body) === "unauthenticated"
}

/** Asks the web app for a fresh role assertion; XHR does not pass through the fetch wrapper that does this for other calls. */
async function refreshRole(): Promise<boolean> {
  try {
    const response = await tracedFetch(CORE_ROLE_REFRESH_PATH, {
      method: "POST",
      cache: "no-store",
    })
    return response.ok
  } catch {
    return false
  }
}

/**
 * Uploads one file to core. `entityId` null lets core use the default entity; with none set core
 * answers `entity_required`, which settles as `needs_entity`. A file over the cap settles as
 * `too_large` without a request. XHR (not fetch) because only it reports upload progress.
 */
export function uploadFile(
  file: File,
  entityId: string | null,
  callbacks: UploadCallbacks
): UploadHandle {
  if (file.size > MAX_UPLOAD_BYTES) {
    return { done: Promise.resolve({ kind: "too_large" }), cancel: () => {} }
  }
  let abort: () => void = () => {}
  let cancelled = false
  const url = uploadUrl(file.name, entityId)
  const register = (next: () => void) => {
    abort = next
  }
  const run = async (): Promise<UploadOutcome> => {
    let attempt = await send(file, url, callbacks, register)
    if (
      !cancelled &&
      attempt.kind === "response" &&
      isUnauthenticated(attempt.raw) &&
      (await refreshRole()) &&
      !cancelled
    ) {
      attempt = await send(file, url, callbacks, register)
    }
    if (cancelled || attempt.kind === "aborted") return { kind: "cancelled" }
    return attempt.kind === "response"
      ? outcomeOf(attempt.raw)
      : { kind: "error" }
  }
  return {
    done: run(),
    cancel: () => {
      cancelled = true
      abort()
    },
  }
}

/** An outcome that ends a row: a cancelled file leaves the list, and one lacking an entity goes back to waiting. */
export type SettledOutcome = Exclude<
  UploadOutcome,
  { kind: "cancelled" } | { kind: "needs_entity" }
>

/** Where one file is in its upload. */
export type RowPhase =
  | { kind: "needs_entity" }
  | { kind: "uploading"; percent: number }
  | { kind: "parsing" }
  | { kind: "settled"; outcome: SettledOutcome }

/** What a file's row says, how it announces it, and whether that waits for the owner or failed. */
export type RowDisplay = {
  role: "status" | "alert"
  message: string
  tone: "neutral" | "warn" | "error"
}

const says = (message: string): RowDisplay => ({
  role: "status",
  message,
  tone: "neutral",
})
const failed = (message: string): RowDisplay => ({
  role: "alert",
  message,
  tone: "error",
})

export function rowDisplay(phase: RowPhase): RowDisplay {
  switch (phase.kind) {
    case "needs_entity":
      return { ...says("Needs a business"), tone: "warn" }
    case "uploading":
      return says(`Uploading · ${phase.percent}%`)
    case "parsing":
      return says("Reading…")
    case "settled":
      return settledDisplay(phase.outcome)
  }
}

function settledDisplay(outcome: SettledOutcome): RowDisplay {
  switch (outcome.kind) {
    case "parsed":
      return says(`Added to ${outcome.entityName}`)
    case "duplicate":
      return says("Already in Documents")
    case "failed":
      return failed(
        outcome.reason === "ocr_unavailable"
          ? "Couldn't read this scan. Text recognition isn't available."
          : "Couldn't read this file."
      )
    case "unsupported":
      return failed("eido can't read this type of file.")
    case "too_large":
      return failed("Larger than 25 MB.")
    case "error":
      return failed("Couldn't upload this file.")
  }
}
