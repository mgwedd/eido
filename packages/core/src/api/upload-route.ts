import type {
  CoreApiError,
  CoreApiUploadList,
  CoreApiUploadResult,
} from "@eido/schemas"
import type { ProfileStore } from "../profile/store"
import {
  ingestUpload,
  listUploads,
  MAX_UPLOAD_BYTES,
  removeUpload,
  sanitizeFilename,
  uploadMimeForFilename,
  uploadResult,
} from "../uploads/uploads"
import type { UploadDeps } from "../uploads/uploads"

/** POST /uploads?name=&entity= (#1302): one file, as the raw request body. GET lists the latest. */
export const UPLOADS_PATH = "/uploads"
/** POST /uploads/:sha256/remove: hides an uploaded document; its bytes stay. */
export const UPLOAD_REMOVE_PATH = /^\/uploads\/([0-9a-f]{64})\/remove$/

export type UploadsDeps = UploadDeps & {
  entities: Pick<ProfileStore, "listEntities" | "getDefaultEntityId">
}

export type UploadRouteResult =
  | { ok: true; status: 200 | 201; body: CoreApiUploadResult }
  | {
      ok: false
      code: CoreApiError["error"]["code"]
      message: string
      fields?: { field: string; message: string }[]
    }

const invalid = (field: string, message: string): UploadRouteResult => ({
  ok: false,
  code: "invalid",
  message: "invalid input",
  fields: [{ field, message }],
})

/**
 * Takes one upload. The body must be `application/octet-stream`: a browser sends that
 * cross-origin only after a CORS preflight, which core never answers, so a cross-site form cannot
 * post a file here. The name is display text only; it is never a path and never logged.
 */
export async function uploadRoute(
  deps: UploadsDeps,
  request: Request,
  params: URLSearchParams
): Promise<UploadRouteResult> {
  const type = request.headers.get("content-type") ?? ""
  if (!/^application\/octet-stream\s*(;|$)/i.test(type)) {
    return {
      ok: false,
      code: "unsupported_media_type",
      message: "content-type must be application/octet-stream",
    }
  }
  const filename = sanitizeFilename(params.get("name") ?? "")
  if (filename === null)
    return invalid("name", "a file name of 1 to 255 characters is required")
  const mime = uploadMimeForFilename(filename)
  if (mime === null) {
    return {
      ok: false,
      code: "unsupported_format",
      message: "this file type cannot be indexed",
    }
  }
  const requested = params.get("entity")
  let entityId: string | null
  if (requested !== null && requested !== "") {
    const entities = await deps.entities.listEntities()
    if (!entities.some((entity) => entity.id === requested))
      return invalid("entity", "no such entity")
    entityId = requested
  } else {
    entityId = await deps.entities.getDefaultEntityId()
  }
  if (entityId === null) {
    return {
      ok: false,
      code: "entity_required",
      message: "choose an entity for this file",
    }
  }
  const declared = Number(request.headers.get("content-length") ?? 0)
  if (declared > MAX_UPLOAD_BYTES) {
    return {
      ok: false,
      code: "payload_too_large",
      message: "request body too large",
    }
  }
  const bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    return {
      ok: false,
      code: "payload_too_large",
      message: "request body too large",
    }
  }
  if (bytes.byteLength === 0) return invalid("body", "the file is empty")
  const outcome = await ingestUpload(deps, {
    bytes,
    filename,
    mime,
    entityId,
  })
  const body = uploadResult(deps.db, outcome.id)
  // Null only for a duplicate of a document stored before entities were required (a legacy row
  // with no entity): the upload is recorded, but there is no summary to show for it.
  if (body === null) {
    return {
      ok: false,
      code: "internal",
      message: "this file is already indexed without an entity",
    }
  }
  return { ok: true, status: outcome.status === "parsed" ? 201 : 200, body }
}

export function uploadListRoute(deps: UploadsDeps): CoreApiUploadList {
  return { uploads: listUploads(deps.db) }
}

/** True when the upload was hidden (or already was); false when no uploaded document has this hash. */
export async function uploadRemoveRoute(
  deps: UploadsDeps,
  match: RegExpExecArray
): Promise<boolean> {
  // The pattern has one capture group, so a match always carries it.
  return removeUpload(deps.db, match[1]!)
}
