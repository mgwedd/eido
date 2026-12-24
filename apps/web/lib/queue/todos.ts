import { tracedFetch } from "@/lib/traced-fetch"
import {
  validateCoreApiThingsTodos,
  type CoreApiThingsTodos,
} from "@eido/schemas"

const TODOS_URL = "/api/core/things/todos"

/** The most ids core answers in one request. */
const MAX_IDS = 100

export type ThingsTodo = CoreApiThingsTodos["todos"][number]

/** What Things calls the to-dos proposals name by id. An id that is not in it has nothing to show. */
export type ThingsTodos = ReadonlyMap<string, ThingsTodo>

export const NO_TODOS: ThingsTodos = new Map()

/**
 * The current title and status of each to-do, read from core, or null when they could not be read.
 * The names only help the owner recognize an id, so a card without them is still whole.
 */
export async function loadTodos(
  ids: readonly string[],
  signal: AbortSignal
): Promise<ThingsTodos | null> {
  if (ids.length === 0) return NO_TODOS
  try {
    const response = await tracedFetch(
      `${TODOS_URL}?ids=${ids.slice(0, MAX_IDS).map(encodeURIComponent).join(",")}`,
      { cache: "no-store", signal }
    )
    if (!response.ok) return null
    const parsed = validateCoreApiThingsTodos(await response.json())
    if (!parsed.ok) return null
    return new Map(parsed.value.todos.map((todo) => [todo.id, todo]))
  } catch {
    return null
  }
}

const SETTLED = {
  completed: "Already completed in Things",
  canceled: "Already cancelled in Things",
  gone: "No longer an open to-do in Things",
} as const satisfies Record<Exclude<ThingsTodo["status"], "open">, string>

/** "Already completed in Things", or undefined while the to-do is open or unknown. */
export function settledNote(todo: ThingsTodo | undefined): string | undefined {
  if (todo === undefined || todo.status === "open") return undefined
  return SETTLED[todo.status]
}
