import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiCollection,
  validateCoreApiCollectionList,
  validateCoreApiConversationList,
  validateCoreApiDocumentList,
  validateCoreApiError,
  type CoreApiCollection,
  type CoreApiDocumentSummary,
} from "@eido/schemas"

const COLLECTIONS_URL = "/api/core/collections"
const DOCUMENTS_URL = "/api/core/documents"
const CONVERSATIONS_URL = "/api/core/conversations"

/** Core takes at most this many documents in one membership request. */
const MEMBERS_PER_REQUEST = 200

export type Collection = CoreApiCollection

/** A document in a collection, as the Documents list reads it. */
export type Member = CoreApiDocumentSummary

/** Core takes at most this many documents on one page of the Documents list. */
const MEMBERS_PAGE = 200

export type CreateResult =
  | { status: "created"; collection: Collection }
  | { status: "name_taken" }
  | { status: "failed" }

const JSON_HEADERS = { "content-type": "application/json" }

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null)
}

/** The live collections, oldest first, or null when core could not be read. */
export async function loadCollections(
  signal: AbortSignal
): Promise<Collection[] | null> {
  try {
    const response = await tracedFetch(COLLECTIONS_URL, {
      cache: "no-store",
      signal,
    })
    if (!response.ok) return null
    const parsed = validateCoreApiCollectionList(await readJson(response))
    return parsed.ok ? parsed.value.collections : null
  } catch {
    return null
  }
}

/** Creates a collection. Names are unique ignoring case; a clash comes back as `name_taken`. */
export async function createCollection(name: string): Promise<CreateResult> {
  try {
    const response = await tracedFetch(COLLECTIONS_URL, {
      method: "POST",
      headers: JSON_HEADERS,
      cache: "no-store",
      body: JSON.stringify({ name }),
    })
    const body = await readJson(response)
    if (response.status === 201) {
      const parsed = validateCoreApiCollection(body)
      return parsed.ok
        ? { status: "created", collection: parsed.value }
        : { status: "failed" }
    }
    const error = validateCoreApiError(body)
    return response.status === 409 &&
      error.ok &&
      error.value.error.code === "duplicate_name"
      ? { status: "name_taken" }
      : { status: "failed" }
  } catch {
    return { status: "failed" }
  }
}

export type RenameResult =
  | { status: "renamed"; collection: Collection }
  | { status: "name_taken" }
  | { status: "failed" }

/** Gives the collection a new name. Names are unique ignoring case; a clash comes back as `name_taken`. */
export async function renameCollection(
  collectionId: string,
  name: string
): Promise<RenameResult> {
  try {
    const response = await tracedFetch(
      `${COLLECTIONS_URL}/${encodeURIComponent(collectionId)}`,
      {
        method: "PATCH",
        headers: JSON_HEADERS,
        cache: "no-store",
        body: JSON.stringify({ name }),
      }
    )
    const body = await readJson(response)
    if (response.ok) {
      const parsed = validateCoreApiCollection(body)
      return parsed.ok
        ? { status: "renamed", collection: parsed.value }
        : { status: "failed" }
    }
    const error = validateCoreApiError(body)
    return response.status === 409 &&
      error.ok &&
      error.value.error.code === "duplicate_name"
      ? { status: "name_taken" }
      : { status: "failed" }
  } catch {
    return { status: "failed" }
  }
}

/** Archives the collection: it leaves the list, and its Ask threads stay readable. */
export async function archiveCollection(
  collectionId: string
): Promise<boolean> {
  try {
    const response = await tracedFetch(
      `${COLLECTIONS_URL}/${encodeURIComponent(collectionId)}`,
      {
        method: "PATCH",
        headers: JSON_HEADERS,
        cache: "no-store",
        body: JSON.stringify({ archived: true }),
      }
    )
    return response.ok
  } catch {
    return false
  }
}

/** Takes the document (by sha256) out of the collection. It stays in Documents. Core treats a repeat as a no-op. */
export async function removeDocument(
  collectionId: string,
  sha256: string
): Promise<Collection | null> {
  try {
    const response = await tracedFetch(
      `${COLLECTIONS_URL}/${encodeURIComponent(collectionId)}/members`,
      {
        method: "DELETE",
        headers: JSON_HEADERS,
        cache: "no-store",
        body: JSON.stringify({ sha256s: [sha256] }),
      }
    )
    if (!response.ok) return null
    const parsed = validateCoreApiCollection(await readJson(response))
    return parsed.ok ? parsed.value : null
  } catch {
    return null
  }
}

/** Every live document in the collection, newest first, or null when core could not be read. */
export async function loadMembers(
  collectionId: string,
  signal: AbortSignal
): Promise<Member[] | null> {
  try {
    const members: Member[] = []
    let offset = 0
    for (;;) {
      const params = new URLSearchParams({
        collection: collectionId,
        limit: String(MEMBERS_PAGE),
        offset: String(offset),
      })
      const response = await tracedFetch(`${DOCUMENTS_URL}?${params}`, {
        cache: "no-store",
        signal,
      })
      if (!response.ok) return null
      const parsed = validateCoreApiDocumentList(await readJson(response))
      if (!parsed.ok) return null
      members.push(...parsed.value.documents)
      if (parsed.value.nextOffset === null) return members
      offset = parsed.value.nextOffset
    }
  } catch {
    return null
  }
}

/** Puts the documents (by sha256) in the collection. Core treats a repeat as a no-op, so a retry is safe. */
export async function addDocuments(
  collectionId: string,
  sha256s: readonly string[]
): Promise<boolean> {
  try {
    for (let start = 0; start < sha256s.length; start += MEMBERS_PER_REQUEST) {
      const response = await tracedFetch(
        `${COLLECTIONS_URL}/${encodeURIComponent(collectionId)}/members`,
        {
          method: "PUT",
          headers: JSON_HEADERS,
          cache: "no-store",
          body: JSON.stringify({
            sha256s: sha256s.slice(start, start + MEMBERS_PER_REQUEST),
          }),
        }
      )
      if (!response.ok) return false
    }
    return true
  } catch {
    return false
  }
}

/** Starts an Ask thread bound to the collection; resolves to its id, or null on any failure. */
export async function startThread(
  collectionId: string,
  title: string
): Promise<string | null> {
  try {
    const response = await tracedFetch(CONVERSATIONS_URL, {
      method: "POST",
      headers: JSON_HEADERS,
      cache: "no-store",
      body: JSON.stringify({ collectionId, title }),
    })
    if (response.status !== 201) return null
    // Core answers with one thread; the list schema is the only one that describes it.
    const parsed = validateCoreApiConversationList({
      conversations: [await readJson(response)],
      nextOffset: null,
    })
    return parsed.ok ? (parsed.value.conversations[0]?.id ?? null) : null
  } catch {
    return null
  }
}

/** "1 document" / "3 documents". */
export function documentCount(count: number): string {
  return `${String(count)} ${count === 1 ? "document" : "documents"}`
}
