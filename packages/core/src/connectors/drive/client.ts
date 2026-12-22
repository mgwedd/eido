import { DriveError } from "./errors"
import type { DriveErrorCode } from "./errors"
export { DriveError } from "./errors"
import { pdfText } from "./pdf"
import { asObject, optionalString } from "../gmail/json"

export type DriveTransport = (
  request: Readonly<{ method: "GET"; url: string }>
) => Promise<Response>
export type DriveFile = { id: string; name: string; mimeType: string }
/** A file as a listing or the changes feed describes it, with what tells one revision from the next. */
export type ListedDriveFile = DriveFile & {
  modifiedTime: string
  /** Drive gives none for its own formats (a Google Doc). */
  md5Checksum?: string
}
export type DriveChange =
  | { kind: "upsert"; file: ListedDriveFile }
  | { kind: "removed"; fileId: string }

const GOOGLE_DOC = "application/vnd.google-apps.document"
/** Whether `readText` can read files of this type. */
export const hasText = (mimeType: string): boolean =>
  mimeType === GOOGLE_DOC ||
  mimeType === "application/pdf" ||
  mimeType.startsWith("text/")
/** `hasText` in Drive's query language, so a listing never returns folders, images or video. */
const HAS_TEXT_QUERY = `trashed = false and (mimeType = '${GOOGLE_DOC}' or mimeType = 'application/pdf' or mimeType contains 'text/')`
const LISTED_FIELDS = "id,name,mimeType,modifiedTime,md5Checksum"

function required(value: unknown, key: string): string {
  const object = asObject(value)
  const text = object === undefined ? undefined : optionalString(object, key)
  if (text === undefined) throw new DriveError("invalid_response")
  return text
}
function file(value: unknown): DriveFile {
  return {
    id: required(value, "id"),
    name: required(value, "name"),
    mimeType: required(value, "mimeType"),
  }
}
function listedFile(value: unknown): ListedDriveFile {
  const md5Checksum = optionalString(asObject(value) ?? {}, "md5Checksum")
  return {
    ...file(value),
    modifiedTime: required(value, "modifiedTime"),
    ...(md5Checksum === undefined ? {} : { md5Checksum }),
  }
}
function array(value: unknown): unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new DriveError("invalid_response")
  return value
}
export function createDriveTransport(options: {
  proxyUrl: string
  fetch?: typeof fetch
}): DriveTransport {
  const send = options.fetch ?? fetch
  return async (request) => {
    try {
      return await send(new URL("/", options.proxyUrl), {
        method: "GET",
        headers: { "x-eido-connector": "drive", "x-eido-target": request.url },
        redirect: "manual",
      })
    } catch {
      throw new DriveError("gate_unavailable")
    }
  }
}
/** Google's reasons for a 403 that no retry changes: the file itself cannot be downloaded. */
const NOT_DOWNLOADABLE = new Set([
  "cannotDownloadFile",
  "cannotDownloadAbusiveFile",
  "exportSizeLimitExceeded",
  "fileNotDownloadable",
])
/** Google's reasons for a 403 that asks for fewer requests, as the gate reads them (ADR 0014). */
const RATE_LIMITED = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "dailyLimitExceeded",
  "sharingRateLimitExceeded",
])

async function failureCode(response: Response): Promise<DriveErrorCode> {
  if (response.status === 410) return "cursor_expired"
  if (response.status === 404) return "not_found"
  if (response.status === 400) return "bad_request"
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return response.status === 429 ? "backing_off" : "read_failed"
  }
  // The gate's egress proxy names its own refusals: a response over its size limit, a spent budget,
  // a connector it is holding back after a failure.
  const refusal = asObject(body)?.["reason"]
  if (refusal === "body_limit") return "too_large"
  if (refusal === "daily_limit") return "daily_limit"
  if (refusal === "connector_open" || refusal === "connector_backoff")
    return "backing_off"
  const errors = asObject(asObject(body)?.["error"])?.["errors"]
  const reason: unknown = Array.isArray(errors)
    ? asObject(errors[0])?.["reason"]
    : undefined
  if (response.status === 429) return "backing_off"
  if (response.status !== 403 || typeof reason !== "string")
    return "read_failed"
  if (RATE_LIMITED.has(reason)) return "backing_off"
  return NOT_DOWNLOADABLE.has(reason) ? "not_downloadable" : "read_failed"
}
export function createDriveClient(transport: DriveTransport) {
  async function get(
    path: string,
    query: Record<string, string | undefined> = {}
  ) {
    const url = new URL(`https://www.googleapis.com/drive/v3/${path}`)
    for (const [key, value] of Object.entries(query))
      if (value !== undefined) url.searchParams.set(key, value)
    const response = await transport({ method: "GET", url: url.href })
    if (!response.ok) throw new DriveError(await failureCode(response))
    return response
  }
  async function json(
    path: string,
    query: Record<string, string | undefined> = {}
  ) {
    let raw: unknown
    try {
      raw = await (await get(path, query)).json()
    } catch (error) {
      if (error instanceof DriveError) throw error
      throw new DriveError("invalid_response")
    }
    const object = asObject(raw)
    if (object === undefined) throw new DriveError("invalid_response")
    return object
  }
  async function listFiles(
    options: { query?: string; pageToken?: string } = {}
  ) {
    // Drive q is a query language. Caller text is a quoted literal, never query syntax.
    const literal = options.query
      ?.replaceAll("\\", "\\\\")
      .replaceAll("'", "\\'")
    const body = await json("files", {
      q:
        options.query === undefined
          ? "trashed = false"
          : `trashed = false and (name contains '${literal}' or fullText contains '${literal}')`,
      pageSize: "100",
      pageToken: options.pageToken,
      fields: "nextPageToken,files(id,name,mimeType)",
    })
    return {
      files: array(body["files"]).map(file),
      nextPageToken: optionalString(body, "nextPageToken"),
    }
  }
  /**
   * One page of the files that have text, at most 1,000, with what tells their revisions apart. A page
   * token lasts a few hours; one Drive refuses is `cursor_expired`, and the listing starts over.
   */
  async function listFilesWithText(options: { pageToken?: string } = {}) {
    let body: Record<string, unknown>
    try {
      body = await json("files", {
        q: HAS_TEXT_QUERY,
        pageSize: "1000",
        pageToken: options.pageToken,
        fields: `nextPageToken,files(${LISTED_FIELDS})`,
      })
    } catch (error) {
      if (
        options.pageToken !== undefined &&
        error instanceof DriveError &&
        (error.code === "bad_request" || error.code === "not_found")
      )
        throw new DriveError("cursor_expired")
      throw error
    }
    return {
      files: array(body["files"]).map(listedFile),
      nextPageToken: optionalString(body, "nextPageToken"),
    }
  }
  /** The text of a file a listing or the changes feed just described: one request. */
  async function readText({ id, mimeType }: DriveFile): Promise<string> {
    const path = `files/${encodeURIComponent(id)}`
    if (mimeType === GOOGLE_DOC)
      return (await get(`${path}/export`, { mimeType: "text/plain" })).text()
    if (mimeType === "application/pdf")
      return pdfText(
        new Uint8Array(await (await get(path, { alt: "media" })).arrayBuffer())
      )
    if (mimeType.startsWith("text/"))
      return (await get(path, { alt: "media" })).text()
    throw new DriveError("unsupported_type")
  }
  return {
    listFiles,
    listFilesWithText,
    readText,
    searchFiles: (query: string, options: { pageToken?: string } = {}) =>
      listFiles({ ...options, query }),
    async getFileText(fileId: string) {
      const path = `files/${encodeURIComponent(fileId)}`
      const metadata = file(await json(path, { fields: "id,name,mimeType" }))
      if (metadata.id !== fileId) throw new DriveError("invalid_response")
      return {
        ...metadata,
        text: await readText(metadata),
        untrusted: true as const,
      }
    },
    async startPageToken() {
      return required(await json("changes/startPageToken"), "startPageToken")
    },
    async changes(pageToken: string) {
      const body = await json("changes", {
        pageToken,
        pageSize: "1000",
        fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${LISTED_FIELDS},trashed))`,
      })
      const changes: DriveChange[] = array(body["changes"]).map((raw) => {
        const change = asObject(raw)
        if (change === undefined) throw new DriveError("invalid_response")
        const entry = asObject(change["file"])
        if (change["removed"] === true || entry?.["trashed"] === true)
          return {
            kind: "removed",
            fileId: required(change, "fileId"),
          }
        return { kind: "upsert", file: listedFile(entry) }
      })
      const nextPageToken = optionalString(body, "nextPageToken")
      const newStartPageToken = optionalString(body, "newStartPageToken")
      if (nextPageToken === undefined && newStartPageToken === undefined)
        throw new DriveError("invalid_response")
      return { changes, nextPageToken, newStartPageToken }
    },
  }
}
export type DriveClient = ReturnType<typeof createDriveClient>
