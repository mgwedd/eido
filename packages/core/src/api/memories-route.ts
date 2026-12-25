import type {
  CoreApiError,
  CoreApiMemory,
  CoreApiMemoryList,
  CoreApiMemoryRequest,
  CoreApiMemoryUndo,
} from "@eido/schemas"
import { MEMORY_LIMIT, MEMORY_MAX_CHARS } from "../memory/text"
import type { MemoryRefusal, MemoryStore } from "../memory/types"

/** `GET`/`POST /memories` (ADR 0026): the owner's memories, or a new one typed in the list. */
export const MEMORIES_PATH = "/memories"
/** `PATCH`/`DELETE /memories/:id`: change one's words, or forget it. */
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
  request: CoreApiMemoryRequest
): Promise<MemoryRouteResult> {
  const saved = await memories.change(id, request.text)
  if (saved === undefined) return NOT_FOUND
  if (!saved.ok) return REFUSED[saved.reason]
  return { ok: true, status: 200, body: saved.memory }
}

/** Undefined once it is forgotten. */
export async function memoryDeleteRoute(
  memories: MemoryStore,
  id: string
): Promise<Refused | undefined> {
  return (await memories.remove(id)) ? undefined : NOT_FOUND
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
  return memories.list().some((memory) => memory.id === id)
    ? SAYS_ELSE
    : NOT_FOUND
}
