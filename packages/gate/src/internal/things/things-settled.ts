import type { DatabaseSync } from "node:sqlite"
import type { GateThingsTodoList } from "@eido/schemas"
import type { GateRequest } from "../http"
import { letGoSettled, waitingOnItems } from "../settled"
import type { ThingsScriptRunner } from "./runner"
import { createThingsReads } from "./things-adapter"
import type { ThingsReads } from "./things-adapter"
import { thingsRoute } from "./things-routes"

/** A deleted to-do reads open here, though it is in no other list. */
const TRASH = "Trash"

/**
 * How long after a waiting proposal's to-do was last seen open in a list the gate asks Things for
 * it by id. Longer than two of core's reads, so a to-do that is still in a list is never asked for.
 */
export const LOOK_AFTER_MS = 25 * 60_000
/** How long until a to-do that was asked for and is not settled is asked for again. */
export const LOOK_AGAIN_MS = 60 * 60_000
/** The most to-dos one look asks for. */
export const LOOKS_PER_RUN = 10

const read = (path: string): GateRequest => ({
  method: "GET",
  path,
  query: new URLSearchParams(),
  headers: {},
  body: () => Promise.reject(new Error("a read has no body")),
})

/**
 * Things' reads, with a to-do that Things says is finished also checked against the waiting
 * proposals: one that would complete or cancel it is let go. Only the answer to a question about
 * that one to-do counts. A list holds the text of many, and text in one could pass for a row about
 * another, so a list only says which to-dos need no question yet.
 *
 * A finished to-do leaves the lists, so after a list was read, a waiting proposal's to-do that has
 * not been in one for a while is asked for by id. That adds no timer: Things is only asked while
 * something else is reading it, and only about proposals that wait. An id that Things does not find
 * proves nothing (the script answers the same for some failures), so that proposal stays.
 */
export function watchThings(
  runner: ThingsScriptRunner,
  { db, now }: { db: DatabaseSync; now: () => number }
): ThingsReads {
  const nextLook = new Map<string, number>()
  let looking = false

  const reads = createThingsReads(runner, ({ id, status }) => {
    if (status === "open") return
    const reason = status === "completed" ? "todo_completed" : "todo_canceled"
    letGoSettled(db, "things", new Map([[id, reason]]), now())
  })
  const listed = ({ items }: GateThingsTodoList): void => {
    for (const { id, status } of items)
      if (status === "open") nextLook.set(id, now() + LOOK_AFTER_MS)
  }

  const watched: ThingsReads = {
    ...reads,
    listTodos: async (listName) => {
      const list = await reads.listTodos(listName)
      if (listName !== TRASH) listed(list)
      // After the route has recorded this read, which may be the one that closes the breaker.
      setImmediate(() => void look())
      return list
    },
    listByDeadline: async (daysAhead) => {
      const list = await reads.listByDeadline(daysAhead)
      listed(list)
      return list
    },
  }

  /** The waiting to-dos whose look is due; one met for the first time is given time to show in a list. */
  function dueLooks(): string[] {
    const waiting = new Map(
      waitingOnItems(db, "things", now()).map(({ itemId, held }) => [
        itemId,
        held,
      ])
    )
    for (const id of nextLook.keys()) if (!waiting.has(id)) nextLook.delete(id)
    for (const id of waiting.keys())
      if (!nextLook.has(id)) nextLook.set(id, now() + LOOK_AFTER_MS)
    return [...nextLook]
      .filter(([id, at]) => at <= now() && waiting.get(id) === false)
      .map(([id]) => id)
  }

  /** Never throws: a look that cannot finish leaves the proposals as they are. */
  async function look(): Promise<void> {
    if (looking) return
    looking = true
    try {
      const due = dueLooks().slice(0, LOOKS_PER_RUN)
      for (const id of due) nextLook.set(id, now() + LOOK_AGAIN_MS)
      for (const id of due) {
        // Through the read route, so the owner's switch, the breaker and the audit all apply.
        const path = `/things/items/${encodeURIComponent(id)}`
        const reply = await thingsRoute(read(path), db, watched, "system")
        if (reply?.status !== 200 && reply?.status !== 404) return
      }
    } catch {
      // The gate is stopping, or its database is locked. The next read of Things looks again.
    } finally {
      looking = false
    }
  }

  return watched
}
