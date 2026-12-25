import type {
  CoreApiError,
  CoreApiMemory,
  CoreApiMemoryChange,
  CoreApiMemoryDelete,
  CoreApiMemoryList,
  CoreApiMemoryRequest,
  CoreApiMemoryUndo,
} from "@eido/schemas"
import { MEMORY_LIMIT, MEMORY_MAX_CHARS, memoryText } from "../memory/text"
import type { MemoryRefusal, MemoryStore } from "../memory/types"

/** `GET`/`POST /memories` (ADR 0026): the owner's memories, or a new one typed in the list. */
export const MEMORIES_PATH = "/memories"
/**
 * `PATCH`/`DELETE /memories/:id`: change one's words, or forget it. Both name the words the owner
 * had on screen, and do nothing to others.
 */
export const MEMORY_PATH = /^\/memories\/([^/]+)$/
/** `POST /memories/:id/undo`: take back what a chat turn did to one. */
export const MEMORY_UNDO_PATH = /^\/memories\/([^/]+)\/undo$/

export type MemoryRouteResult =
  | { ok: true; status: 200 | 201; body: CoreApiMemory }
  | {
      ok: false
      code: CoreApiError["error"]["code"]
      message: string
      fields?: { field: string; message: string }[]
    }

type Refused = Extract<MemoryRouteResult, { ok: false }>

const NOT_FOUND: Refused = {
  ok: false,
  code: "not_found",
  message: "no such memory",
}

/** The owner changed the words again since, and those stay. */
const SAYS_ELSE: Refused = {
  ok: false,
  code: "invalid_transition",
  message: "the memory was changed since",
}

const badText = (message: string): Refused => ({
  ok: false,
  code: "invalid",
  message: "invalid input",
  fields: [{ field: "text", message }],
})

/** Each says why, and none repeats the words that were refused. */
const REFUSED: Readonly<Record<MemoryRefusal, Refused>> = {
  full: {
    ok: false,
    code: "invalid_transition",
    message: `eido keeps at most ${String(MEMORY_LIMIT)} memories`,
  },
  secret: badText("eido does not keep passwords, codes or account numbers"),
  unusable: badText(
    `must be plain words, at most ${String(MEMORY_MAX_CHARS)} characters`
  ),
}

const memoryNow = (memories: MemoryStore, id: string) =>
  memories.list().find((memory) => memory.id === id)

export function memoryListRoute(memories: MemoryStore): CoreApiMemoryList {
  return { memories: memories.list(), most: MEMORY_LIMIT }
}

export async function memoryCreateRoute(
  memories: MemoryStore,
  request: CoreApiMemoryRequest
): Promise<MemoryRouteResult> {
  const saved = await memories.save(request.text, { origin: "list" })
  if (!saved.ok) return REFUSED[saved.reason]
  return {
    ok: true,
    status: saved.known === true ? 200 : 201,
    body: saved.memory,
  }
}

export async function memoryChangeRoute(
  memories: MemoryStore,
  id: string,
  { text, was }: CoreApiMemoryChange
): Promise<MemoryRouteResult> {
  const saved = await memories.change(id, text, { was })
  if (saved === undefined) {
    const now = memoryNow(memories, id)
    if (now === undefined) return NOT_FOUND
    const asked = memoryText(text)
    // Asked again after an answer that got lost: it says so already.
    return asked.ok && now.text === asked.text
      ? { ok: true, status: 200, body: now }
      : SAYS_ELSE
  }
  if (!saved.ok) return REFUSED[saved.reason]
  return { ok: true, status: 200, body: saved.memory }
}

/** Undefined once it is forgotten. */
export async function memoryDeleteRoute(
  memories: MemoryStore,
  id: string,
  { was }: CoreApiMemoryDelete
): Promise<Refused | undefined> {
  if (await memories.remove(id, was)) return undefined
  return memoryNow(memories, id) === undefined ? NOT_FOUND : SAYS_ELSE
}

/** Undefined once it is taken back. The words are compared where they are written. */
export async function memoryUndoRoute(
  memories: MemoryStore,
  id: string,
  { text, before }: CoreApiMemoryUndo
): Promise<Refused | undefined> {
  const done =
    before === undefined
      ? await memories.remove(id, text)
      : await memories.change(id, before, { was: text })
  if (typeof done === "object" && !done.ok) return REFUSED[done.reason]
  if (done !== undefined && done !== false) return undefined
  const now = memoryNow(memories, id)
  if (now === undefined) return NOT_FOUND
  // Asked again after an answer that got lost: it was taken back already.
  return now.text === before ? undefined : SAYS_ELSE
}
