import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiDocumentList,
  validateCoreApiDocumentType,
  validateGatePendingIntentList,
  validateGateProposeResult,
  type CoreApiDocumentList,
  type CoreApiDocumentType,
  type CoreApiDocumentTypeRequest,
  type DocumentTypeLabel,
} from "@eido/schemas"

export type DocumentItem = CoreApiDocumentList["documents"][number]

const DOCUMENTS_URL = "/api/core/documents"

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  gmail: "Gmail",
  "proton-mail": "Proton Mail",
  "google-drive": "Drive",
  "local-folder": "Files",
  files: "Files",
  proton: "Proton Mail",
  "apple-eventkit": "Apple Calendar",
  things: "Things",
  messages: "Messages",
}

export function formatSourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source
}

/** What eido keeps from an app rather than a file, by the type it stores it under. */
const TYPE_LABELS: Readonly<Record<string, string>> = {
  "application/x-eido-things-todo": "To-do",
  "application/x-eido-calendar-event": "Event",
  "application/x-eido-message": "Text message",
  "application/x-eido-proton-skipped": "Email, not read",
  "application/x-eido-mail-not-read": "Email, not read",
  "message/rfc822": "Email",
}

/** The type column: what the document was read as or set to, else what kind of file it is. */
export function formatDocumentType(
  doc: Pick<DocumentItem, "type" | "mime">
): string {
  return doc.type || (TYPE_LABELS[doc.mime] ?? doc.mime)
}

/** Formats a document date (occurred or ingested) as short month and day (e.g. "Oct 12"). */
export function formatDocumentDate(isoString: string): string {
  try {
    const date = new Date(
      isoString.includes("T") ? isoString : `${isoString}T00:00:00Z`
    )
    if (Number.isNaN(date.getTime())) return isoString
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(date)
  } catch {
    return isoString
  }
}

/** Formats source with provenance distinguishing Files, Drive and Gmail attachment per design. */
export function formatDocumentSource(
  source: string,
  entityName?: string,
  mime?: string
): string {
  if (source === "local-folder" || source === "files") {
    return entityName ? `Files/${entityName}` : "Files"
  }
  if (source === "gmail") {
    return mime &&
      mime !== "message/rfc822" &&
      mime !== "application/x-eido-mail-not-read"
      ? "Gmail attachment"
      : "Gmail"
  }
  if (source === "proton-mail") {
    return mime && mime !== "message/rfc822"
      ? "Proton attachment"
      : "Proton Mail"
  }
  if (source === "google-drive" || source === "drive") {
    return "Drive"
  }
  if (source === "proton-drive") {
    return "Proton Drive"
  }
  return formatSourceLabel(source)
}

/** Formats an ingested date for the table or list view. */
export function formatIngestedDate(isoString: string): string {
  try {
    const date = new Date(isoString)
    if (Number.isNaN(date.getTime())) return isoString
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(date)
  } catch {
    return isoString
  }
}

export interface LoadDocumentsOptions {
  entity?: string
  source?: string
  type?: string
  q?: string
  limit?: number
  offset?: number
}

export type DocumentLoadResult =
  | { status: "ok"; data: CoreApiDocumentList }
  | { status: "unauthenticated" }
  | { status: "error"; message: string }

/**
 * Loads documents from core over HTTP.
 */
export async function loadDocumentsList(
  signal: AbortSignal,
  options: LoadDocumentsOptions = {}
): Promise<DocumentLoadResult> {
  try {
    const origin =
      typeof window !== "undefined"
        ? window.location.origin
        : "http://localhost"
    const url = new URL(DOCUMENTS_URL, origin)
    if (options.entity && options.entity !== "all") {
      url.searchParams.set("entity", options.entity)
    }
    if (options.source && options.source !== "all") {
      url.searchParams.set("source", options.source)
    }
    if (options.type) {
      url.searchParams.set("type", options.type)
    }
    if (options.q) {
      url.searchParams.set("q", options.q)
    }
    if (typeof options.limit === "number") {
      url.searchParams.set("limit", String(options.limit))
    }
    if (typeof options.offset === "number" && options.offset > 0) {
      url.searchParams.set("offset", String(options.offset))
    }

    const response = await tracedFetch(url.toString(), {
      cache: "no-store",
      signal,
    })

    if (response.status === 401) {
      return { status: "unauthenticated" }
    }
    if (!response.ok) {
      return {
        status: "error",
        message: `HTTP ${response.status}`,
      }
    }

    const body: unknown = await response.json()
    const parsed = validateCoreApiDocumentList(body)
    if (!parsed.ok) {
      return {
        status: "error",
        message: `Invalid schema: ${parsed.errors.join("; ")}`,
      }
    }

    return { status: "ok", data: parsed.value }
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error
    }
    return {
      status: "error",
      message: error instanceof Error ? error.message : "Network error",
    }
  }
}

/** Returns whether the source represents a local file. */
export function isLocalFile(source: string): boolean {
  return source === "local-folder" || source === "files"
}

/** Parses root and relative path from a local file document. */
export function parseFileLocation(
  source: string,
  sourceRef: string
): { root: string; path: string } | null {
  if (!isLocalFile(source)) return null
  try {
    const parsed: unknown = JSON.parse(sourceRef)
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      parsed[0].length > 0 &&
      parsed[1].length > 0
    ) {
      return { root: parsed[0], path: parsed[1] }
    }
  } catch {
    const slash = sourceRef.indexOf("/")
    if (slash > 0) {
      return {
        root: sourceRef.slice(0, slash),
        path: sourceRef.slice(slash + 1),
      }
    }
  }
  return null
}

export type ProposeTrashResult =
  { ok: true; intentId: string } | { ok: false; message: string }

/** Proposes moving a local file to Eido Trash (file.delete intent). */
export async function proposeMoveToTrash(
  root: string,
  path: string,
  signal?: AbortSignal
): Promise<ProposeTrashResult> {
  try {
    const response = await tracedFetch("/api/core/intents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({
        intent: {
          kind: "file.delete",
          args: { root, path },
        },
        origin: "reactive",
      }),
      signal,
    })
    if (!response.ok) {
      return { ok: false, message: `Core answered HTTP ${response.status}` }
    }
    const parsed = validateGateProposeResult(await response.json())
    if (!parsed.ok || parsed.value.tier === "forbidden") {
      return { ok: false, message: "Intent was rejected or forbidden" }
    }
    return { ok: true, intentId: parsed.value.id }
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error
    }
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Network error",
    }
  }
}

/** Loads currently pending file.delete intents from gate queue to match pending files. */
export async function loadPendingTrashKeys(
  signal?: AbortSignal
): Promise<Set<string>> {
  const keys = new Set<string>()
  try {
    const response = await tracedFetch("/api/gate/approvals", {
      cache: "no-store",
      signal,
    })
    if (!response.ok) return keys
    const parsed = validateGatePendingIntentList(await response.json())
    if (!parsed.ok) return keys
    for (const item of parsed.value.intents) {
      if (item.kind === "file.delete") {
        if (item.subtitle) {
          keys.add(item.subtitle)
          const slash = item.subtitle.indexOf("/")
          if (slash !== -1) {
            keys.add(item.subtitle.slice(slash + 1))
          }
        }
        if (item.title && item.title.startsWith("Move to Eido Trash: ")) {
          keys.add(item.title.replace("Move to Eido Trash: ", ""))
        }
      }
    }
  } catch {
    // Ignore network error on pending check
  }
  return keys
}

export type SetDocumentTypeResult =
  { ok: true; body: CoreApiDocumentType } | { ok: false }

/** Sets the owner's type for a document: core answers 400 for a type outside the set, 404 when it is gone. */
export async function setDocumentType(
  sha256: string,
  type: DocumentTypeLabel,
  signal?: AbortSignal
): Promise<SetDocumentTypeResult> {
  try {
    const request: CoreApiDocumentTypeRequest = { type }
    const response = await tracedFetch(`${DOCUMENTS_URL}/${sha256}/type`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(request),
      signal,
    })
    if (!response.ok) return { ok: false }
    const parsed = validateCoreApiDocumentType(
      await response.json().catch(() => null)
    )
    if (!parsed.ok || parsed.value.sha256 !== sha256) return { ok: false }
    return { ok: true, body: parsed.value }
  } catch {
    return { ok: false }
  }
}
