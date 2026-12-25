import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiError,
  validateCoreApiMemory,
  validateCoreApiMemoryChange,
  validateCoreApiMemoryList,
  validateCoreApiMemoryRequest,
  type AskRemembered,
  type CoreApiMemory,
  type CoreApiMemoryChange,
  type CoreApiMemoryDelete,
  type CoreApiMemoryList,
  type CoreApiMemoryRequest,
  type CoreApiMemoryUndo,
  type ValidationResult,
} from "@eido/schemas"

// What the owner told eido about how they like things (ADR 0026), as the list and the chat read
// and change it. Nothing here is kept in the browser.

export type Memory = CoreApiMemory

const MEMORIES_URL = "/api/core/memories"

/** The most characters a memory has, as core's schema says. */
export const MEMORY_LENGTH = 300

export type MemoriesLoad =
  | { status: "ready"; list: CoreApiMemoryList }
  /** Whoever is signed in is not the owner. */
  | { status: "forbidden" }
  | { status: "failed" }

export type MemoryWrite =
  | { status: "saved"; memory: Memory }
  /** Core did not take the words; `message` says why, for the field they stand in. */
  | { status: "invalid"; message?: string }
  | { status: "full" }
  /** The memory was deleted somewhere else. */
  | { status: "gone" }
  /** It says something else than what the owner had on screen, so nothing was done. */
  | { status: "changed" }
  | { status: "failed" }

const urlOf = (id: string) => `${MEMORIES_URL}/${encodeURIComponent(id)}`

const readJson = (response: Response): Promise<unknown> =>
  response.json().catch(() => null)

/** Every memory, newest first. */
export async function loadMemories(
  signal?: AbortSignal
): Promise<MemoriesLoad> {
  try {
    const response = await tracedFetch(MEMORIES_URL, {
      cache: "no-store",
      ...(signal === undefined ? {} : { signal }),
    })
    if (response.status === 403) return { status: "forbidden" }
    if (!response.ok) return { status: "failed" }
    const parsed = validateCoreApiMemoryList(await readJson(response))
    return parsed.ok
      ? { status: "ready", list: parsed.value }
      : { status: "failed" }
  } catch {
    return { status: "failed" }
  }
}

async function write(
  method: "POST" | "PATCH",
  url: string,
  request: ValidationResult<CoreApiMemoryRequest | CoreApiMemoryChange>
): Promise<MemoryWrite> {
  if (!request.ok) return { status: "invalid" }
  try {
    const response = await tracedFetch(url, {
      method,
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(request.value),
    })
    const body = await readJson(response)
    if (response.ok) {
      const parsed = validateCoreApiMemory(body)
      return parsed.ok
        ? { status: "saved", memory: parsed.value }
        : { status: "failed" }
    }
    if (response.status === 409)
      return { status: method === "POST" ? "full" : "changed" }
    if (response.status === 404) return { status: "gone" }
    if (response.status !== 422) return { status: "failed" }
    const error = validateCoreApiError(body)
    const message = error.ok
      ? error.value.error.fields?.find(({ field }) => field === "text")?.message
      : undefined
    return { status: "invalid", ...(message === undefined ? {} : { message }) }
  } catch {
    return { status: "failed" }
  }
}

/** Keeps new words. The same words again give back the memory that has them, so a retry is safe. */
export const addMemory = (text: string): Promise<MemoryWrite> =>
  write(
    "POST",
    MEMORIES_URL,
    validateCoreApiMemoryRequest({ text: text.trim() })
  )

/** Gives the memory that says `was` other words. */
export const changeMemory = (
  { id, text: was }: Pick<Memory, "id" | "text">,
  text: string
): Promise<MemoryWrite> =>
  write(
    "PATCH",
    urlOf(id),
    validateCoreApiMemoryChange({ text: text.trim(), was })
  )

/** `gone`: there was none to delete any more. `changed`: it says something else than `text` now. */
export async function deleteMemory({
  id,
  text,
}: Pick<Memory, "id" | "text">): Promise<
  "deleted" | "gone" | "changed" | "failed"
> {
  const shown: CoreApiMemoryDelete = { was: text }
  try {
    const response = await tracedFetch(urlOf(id), {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(shown),
    })
    if (response.ok) return "deleted"
    if (response.status === 404) return "gone"
    return response.status === 409 ? "changed" : "failed"
  } catch {
    return "failed"
  }
}

/**
 * Takes back what a turn saved. One that is no longer there counts as taken back. `changed`: the
 * owner changed the words again since, and those stay.
 */
export async function takeBack({
  id,
  text,
  before,
}: AskRemembered): Promise<"done" | "changed" | "failed"> {
  const undo: CoreApiMemoryUndo = {
    text,
    ...(before === undefined ? {} : { before }),
  }
  try {
    const { ok, status } = await tracedFetch(`${urlOf(id)}/undo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(undo),
    })
    if (ok || status === 404) return "done"
    return status === 409 ? "changed" : "failed"
  } catch {
    return "failed"
  }
}

/** "Saved Dec 24", or "Changed Dec 24" once the words were changed. Another year is named. */
export function memoryDate(
  { savedAt, changedAt }: Pick<Memory, "savedAt" | "changedAt">,
  now: Date
): string {
  const date = new Date(changedAt ?? savedAt)
  const day = date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  })
  return `${changedAt === undefined ? "Saved" : "Changed"} ${day}`
}

/**
 * Where a memory stood that is no longer in the list, with the words that would put it back. They
 * live only here, in the open card.
 */
export type Hole = {
  id: string
  text: string
  /** It had been deleted somewhere else: `text` is what the owner wanted it to say. */
  elsewhere: boolean
  /** The rows that stood under it, nearest first. */
  under: readonly string[]
}

export type Row = { memory: Memory } | { hole: Hole }

export const rowId = (row: Row): string =>
  "hole" in row ? row.hole.id : row.memory.id

/** The list with each hole above the nearest row that stood under it, or last when none is left. */
export function withHoles(
  memories: readonly Memory[],
  holes: readonly Hole[]
): Row[] {
  const rows: Row[] = memories.map((memory) => ({ memory }))
  // The newest hole goes first: an older one may have stood right above it.
  for (const hole of [...holes].reverse()) {
    if (rows.some((row) => rowId(row) === hole.id)) continue
    const below = hole.under
      .map((id) => rows.findIndex((row) => rowId(row) === id))
      .find((index) => index >= 0)
    rows.splice(below ?? rows.length, 0, { hole })
  }
  return rows
}
