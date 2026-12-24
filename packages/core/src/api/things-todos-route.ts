import type { DatabaseSync } from "node:sqlite"
import type { CoreApiError, CoreApiThingsTodos } from "@eido/schemas"
import {
  THINGS_CONNECTOR,
  THINGS_MIME,
  thingsTodoRef,
} from "../connectors/things/sync"

/** GET /things/todos?ids=a,b: what Things calls the to-dos an approval names only by id. */
export const THINGS_TODOS_PATH = "/things/todos"

/** The most ids one request may name. */
export const THINGS_TODOS_MAX_IDS = 100

const MAX_ID_CHARS = 128
const MAX_TITLE_CHARS = 500

export type ThingsTodosRouteResult =
  | { ok: true; body: CoreApiThingsTodos }
  | { ok: false; code: CoreApiError["error"]["code"]; message: string }

type Status = CoreApiThingsTodos["todos"][number]["status"]

const STATUSES: readonly Status[] = ["open", "completed", "canceled", "gone"]

const isStatus = (value: unknown): value is Status =>
  STATUSES.some((status) => status === value)

const HEAD = `SELECT sha256 FROM document_heads WHERE source = ? AND source_ref = ?`

/** The version a head names, so an older title or status never shows. */
const VERSION = `SELECT t.title, f.status
  FROM documents d
  JOIN things_todo_facts f ON f.sha256 = d.sha256
  JOIN document_text t ON t.sha256 = d.sha256
  WHERE d.sha256 = ? AND d.mime = ?`

/** The sync empties a head when Things lets go of a to-do; its last version says what it was called. */
const LAST_VERSION = `SELECT t.title, 'gone' AS status
  FROM things_todo_facts f
  JOIN document_text t ON t.sha256 = f.sha256
  WHERE f.todo_id = ? ORDER BY f.rowid DESC LIMIT 1`

/** The current version of each named to-do, in the order asked. An unknown id is left out. */
export function thingsTodosRoute(
  db: DatabaseSync,
  query: URLSearchParams
): ThingsTodosRouteResult {
  const ids = [
    ...new Set((query.get("ids") ?? "").split(",").filter((id) => id !== "")),
  ]
  if (
    ids.length === 0 ||
    ids.length > THINGS_TODOS_MAX_IDS ||
    ids.some((id) => id.length > MAX_ID_CHARS)
  ) {
    return {
      ok: false,
      code: "bad_request",
      message: `ids must name 1 to ${String(THINGS_TODOS_MAX_IDS)} to-dos`,
    }
  }
  const heads = db.prepare(HEAD)
  const version = db.prepare(VERSION)
  const lastVersion = db.prepare(LAST_VERSION)
  const todos = ids.flatMap((id) => {
    const head = heads.get(THINGS_CONNECTOR, thingsTodoRef(id))
    if (head === undefined) return []
    const sha256 = head["sha256"]
    const row =
      typeof sha256 === "string"
        ? version.get(sha256, THINGS_MIME)
        : lastVersion.get(id)
    const status = row?.["status"]
    if (!isStatus(status)) return []
    const title = row?.["title"]
    return [
      {
        id,
        title: typeof title === "string" ? title.slice(0, MAX_TITLE_CHARS) : "",
        status,
      },
    ]
  })
  return { ok: true, body: { todos } }
}
