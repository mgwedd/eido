import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiCollection,
  validateCoreApiCollectionList,
  validateCoreApiConversationList,
  validateCoreApiError,
  type CoreApiCollection,
} from "@eido/schemas"

const COLLECTIONS_URL = "/api/core/collections"
const CONVERSATIONS_URL = "/api/core/conversations"

/** Core takes at most this many documents in one membership request. */
const MEMBERS_PER_REQUEST = 200

export type Collection = CoreApiCollection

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
