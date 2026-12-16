import type {
  CoreApiCollection,
  CoreApiCollectionList,
  CoreApiConversationCreate,
  CoreApiConversationList,
  CoreApiError,
} from "@eido/schemas"
import {
  addMembers,
  DEFAULT_CONVERSATION_LIMIT,
  createCollection,
  getConversationItem,
  listCollections,
  listConversations,
  MAX_CONVERSATION_LIMIT,
  removeMembers,
  updateCollection,
} from "../collections/collections"
import type { CollectionDeps } from "../collections/collections"
import type { ConversationStore } from "../conversation/store"

/** `GET`/`POST /collections` (#1304): the live collections, or a new one. */
export const COLLECTIONS_PATH = "/collections"
/** `PATCH /collections/:id`: rename, archive or restore. */
export const COLLECTION_PATH = /^\/collections\/([^/]+)$/
/** `PUT`/`DELETE /collections/:id/members`: add or remove documents by hash. */
export const COLLECTION_MEMBERS_PATH = /^\/collections\/([^/]+)\/members$/
/** `GET /conversations`: the Ask threads, most recently active first. `POST`: start one. */
export const CONVERSATION_LIST_PATH = "/conversations"

type FieldError = { field: string; message: string }

export type CollectionRouteResult =
  | { ok: true; status: 200 | 201; body: CoreApiCollection }
  | {
      ok: false
      code: CoreApiError["error"]["code"]
      message: string
      fields?: FieldError[]
    }

export type ConversationListResult =
  | { ok: true; body: CoreApiConversationList }
  | {
      ok: false
      code: CoreApiError["error"]["code"]
      message: string
      fields: FieldError[]
    }

const invalid = (field: string, message: string): CollectionRouteResult => ({
  ok: false,
  code: "invalid",
  message: "invalid input",
  fields: [{ field, message }],
})

const DUPLICATE_NAME: CollectionRouteResult = {
  ok: false,
  code: "duplicate_name",
  message: "a collection with this name already exists",
}

const NOT_FOUND: CollectionRouteResult = {
  ok: false,
  code: "not_found",
  message: "no such collection",
}

export function collectionListRoute(
  deps: CollectionDeps
): CoreApiCollectionList {
  return { collections: listCollections(deps.db) }
}

export async function collectionCreateRoute(
  deps: CollectionDeps,
  request: { name: string }
): Promise<CollectionRouteResult> {
  const result = await createCollection(deps, request.name)
  if (!result.ok) return DUPLICATE_NAME
  return { ok: true, status: 201, body: result.collection }
}

export async function collectionUpdateRoute(
  deps: CollectionDeps,
  id: string,
  change: { name?: string; archived?: boolean }
): Promise<CollectionRouteResult> {
  if (change.name === undefined && change.archived === undefined)
    return invalid("name", "name or archived is required")
  const result = await updateCollection(deps, id, change)
  if (result.ok) return { ok: true, status: 200, body: result.collection }
  return result.reason === "not_found" ? NOT_FOUND : DUPLICATE_NAME
}

/**
 * Adds (`PUT`) or removes (`DELETE`) documents. Both are idempotent: repeating a request leaves
 * the same membership. The answer is the collection with its new count.
 */
export async function collectionMembersRoute(
  deps: CollectionDeps,
  id: string,
  action: "add" | "remove",
  request: { sha256s: readonly string[] }
): Promise<CollectionRouteResult> {
  const result =
    action === "add"
      ? await addMembers(deps, id, request.sha256s)
      : await removeMembers(deps, id, request.sha256s)
  if (result.ok) return { ok: true, status: 200, body: result.collection }
  if (result.reason === "not_found") return NOT_FOUND
  return {
    ok: false,
    code: "invalid",
    message: "invalid input",
    fields: result.indexes.map((index) => ({
      field: `sha256s[${String(index)}]`,
      message: "no such document",
    })),
  }
}

type ConversationItem = CoreApiConversationList["conversations"][number]

export type ConversationCreateResult =
  | { ok: true; body: ConversationItem }
  | { ok: false; code: "not_found"; message: string }

/**
 * Starts an Ask thread. With `collectionId` the thread is bound to that live collection for good;
 * an unknown or archived collection is `not_found`, since the collection list does not offer it.
 */
export async function conversationCreateRoute(
  deps: CollectionDeps & { conversations: ConversationStore },
  request: CoreApiConversationCreate
): Promise<ConversationCreateResult> {
  const { collectionId, title } = request
  if (collectionId !== undefined && !isLiveCollection(deps.db, collectionId))
    return { ok: false, code: "not_found", message: "no such collection" }
  const created = await deps.conversations.createConversation({
    ...(collectionId === undefined ? {} : { collectionId }),
    ...(title === undefined ? {} : { title: title.trim() }),
  })
  const item = getConversationItem(deps.db, created.id)
  if (item === null) throw new Error("thread missing after create")
  return { ok: true, body: item }
}

function isLiveCollection(db: CollectionDeps["db"], id: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM collections WHERE id = ? AND archived_at IS NULL")
      .get(id) !== undefined
  )
}

const DIGITS = /^\d+$/

/** `limit` (1 to 100, default 50) and `offset` (0 or more) of the page asked for. */
export function conversationListRoute(
  deps: CollectionDeps,
  params: URLSearchParams
): ConversationListResult {
  const fields: FieldError[] = []
  const read = (
    name: string,
    min: number,
    max: number,
    fallback: number
  ): number => {
    const raw = params.get(name)?.trim()
    if (raw === undefined || raw === "") return fallback
    const value = DIGITS.test(raw) ? Number(raw) : NaN
    if (!(value >= min && value <= max)) {
      fields.push({
        field: name,
        message: `must be an integer from ${String(min)} to ${String(max)}`,
      })
    }
    return value
  }
  const limit = read(
    "limit",
    1,
    MAX_CONVERSATION_LIMIT,
    DEFAULT_CONVERSATION_LIMIT
  )
  const offset = read("offset", 0, Number.MAX_SAFE_INTEGER, 0)
  if (fields.length > 0)
    return { ok: false, code: "invalid", message: "invalid input", fields }
  return { ok: true, body: listConversations(deps.db, limit, offset) }
}
