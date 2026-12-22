import { DriveError } from "./errors"
import type { DriveErrorCode } from "./errors"
export { DriveError } from "./errors"
import { pdfText } from "./pdf"
import { asObject, optionalString } from "../gmail/json"

export type DriveTransport = (
  request: Readonly<{ method: "GET"; url: string }>
) => Promise<Response>
export type DriveFile = { id: string; name: string; mimeType: string }
export type DriveChange =
  { kind: "upsert"; file: DriveFile } | { kind: "removed"; fileId: string }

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

async function failureCode(response: Response): Promise<DriveErrorCode> {
  if (response.status === 410) return "cursor_expired"
  if (response.status === 404) return "not_found"
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return "read_failed"
  }
  // The gate's egress proxy names its own refusals: a response over its size limit, a spent budget.
  const refusal = asObject(body)?.["reason"]
  if (refusal === "body_limit") return "too_large"
  if (refusal === "daily_limit") return "daily_limit"
  const errors = asObject(asObject(body)?.["error"])?.["errors"]
  const reason: unknown = Array.isArray(errors)
    ? asObject(errors[0])?.["reason"]
    : undefined
  return response.status === 403 &&
    typeof reason === "string" &&
    NOT_DOWNLOADABLE.has(reason)
    ? "not_downloadable"
    : "read_failed"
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
  /** The text of a file a listing or the changes feed just described: one request. */
  async function readText({ id, mimeType }: DriveFile): Promise<string> {
    const path = `files/${encodeURIComponent(id)}`
    if (mimeType === "application/vnd.google-apps.document")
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
        pageSize: "100",
        fields:
          "nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType,trashed))",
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
        return { kind: "upsert", file: file(entry) }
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
