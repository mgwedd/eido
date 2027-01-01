import type { DatabaseSync } from "node:sqlite"
import {
  validateGateMailSortList,
  validateGateMailSortUndoRequest,
} from "@eido/schemas"
import type { GateMailSortIds } from "@eido/schemas"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { atomically } from "../transaction"
import { listProblem, saveList, sorts } from "./lists"
import type { MailSorts, StatusResult } from "./run"

/** The largest list body: 20,000 messages with their ids and senders. Every other route keeps 1 MiB. */
export const MAX_LIST_BYTES = 5 * 1024 * 1024

const LISTS_PATH = "/mail/sort/lists"

function parsed(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) }
  } catch {
    return undefined
  }
}

const invalid = (error: string | undefined): Reply =>
  apiError(
    400,
    "invalid_request",
    `the body is not a list of messages: ${(error ?? "").slice(0, 200)}`
  )

/** POST /mail/sort/lists on the data plane: stores the messages an `email.sort` will name by hash. */
export async function sortListRoute(
  request: GateRequest,
  db: DatabaseSync
): Promise<Reply | undefined> {
  if (request.method !== "POST" || request.path !== LISTS_PATH) return undefined
  const body = await request.body(MAX_LIST_BYTES)
  if (!body.ok)
    return apiError(413, "invalid_request", "the body is over 5 MiB")
  const json = parsed(body.text)
  if (json === undefined)
    return apiError(400, "invalid_request", "the body is not valid JSON")
  const checked = validateGateMailSortList(json.value)
  if (!checked.ok) return invalid(checked.errors[0])
  const list = checked.value
  const problem = listProblem(list)
  if (problem !== undefined) return invalid(problem)
  if (!sorts(db, list.connector))
    return apiError(
      409,
      "unavailable",
      "no connector of that name can sort mail now"
    )
  return {
    status: 201,
    body: atomically(db, () => saveList(db, list, new Date())),
  }
}

const NOT_SET_UP = () =>
  apiError(503, "unavailable", "sorting mail is not configured")

const gone = (code: "not_found" | "hash_mismatch"): Reply =>
  code === "not_found"
    ? apiError(404, "not_found", "no such batch")
    : apiError(409, "unavailable", "the batch no longer matches its record")

const statusReply = (result: StatusResult): Reply =>
  result.ok ? { status: 200, body: result.status } : gone(result.code)

/** GET /mail/sort: which batches there are, as the gate knows them, whoever recorded them. */
export function sortIds(sorts: MailSorts | undefined): Reply {
  if (sorts === undefined) return NOT_SET_UP()
  const body: GateMailSortIds = { intentIds: sorts.list() }
  return { status: 200, body }
}

/** GET /mail/sort/:id */
export function sortStatus(sorts: MailSorts | undefined, id: string): Reply {
  return sorts === undefined ? NOT_SET_UP() : statusReply(sorts.status(id))
}

/** The `group` and `offset` of a query that has nothing else; no offset is the first page. */
function pageOf(
  query: URLSearchParams
): { group: number; offset: number } | undefined {
  const { group, offset = "0", ...others } = Object.fromEntries(query)
  return query.size === new Set(query.keys()).size &&
    Object.keys(others).length === 0 &&
    group !== undefined &&
    /^\d{1,2}$/.test(group) &&
    /^\d{1,5}$/.test(offset)
    ? { group: Number(group), offset: Number(offset) }
    : undefined
}

/** GET /mail/sort/:id/senders?group=&offset= */
export function sortSenders(
  sorts: MailSorts | undefined,
  request: GateRequest,
  id: string
): Reply {
  if (sorts === undefined) return NOT_SET_UP()
  const page = pageOf(request.query)
  const result = page && sorts.senders(id, page.group, page.offset)
  if (result?.ok) return { status: 200, body: result.page }
  return result === undefined || result.code === "no_page"
    ? apiError(400, "invalid_request", "no such page of senders")
    : gone(result.code)
}

/** POST /mail/sort/:id/stop: answers at once; the run ends after the chunk it is in. */
export async function sortStop(
  sorts: MailSorts | undefined,
  request: GateRequest,
  id: string
): Promise<Reply> {
  if (sorts === undefined) return NOT_SET_UP()
  const body = await request.body()
  const json = body.ok ? parsed(body.text)?.value : undefined
  if (
    typeof json !== "object" ||
    json === null ||
    Array.isArray(json) ||
    Object.keys(json).length > 0
  )
    return apiError(400, "invalid_request", "expected an empty object")
  const before = sorts.status(id)
  if (!before.ok && before.code === "not_found") return statusReply(before)
  return sorts.stop(id)
    ? statusReply(sorts.status(id))
    : apiError(409, "already_decided", "this batch is not running")
}

/** POST /mail/sort/:id/undo: answers at once with how it stands; the undo goes on by itself. */
export async function sortUndo(
  sorts: MailSorts | undefined,
  request: GateRequest,
  id: string
): Promise<Reply> {
  if (sorts === undefined) return NOT_SET_UP()
  const body = await request.body()
  const checked = validateGateMailSortUndoRequest(
    body.ok ? parsed(body.text)?.value : undefined
  )
  if (!checked.ok)
    return apiError(
      400,
      "invalid_request",
      `the body is not an undo request: ${(checked.errors[0] ?? "").slice(0, 200)}`
    )
  const before = sorts.status(id)
  if (!before.ok) return statusReply(before)
  const started = sorts.undo(id, checked.value.group)
  if (started.ok) return statusReply(sorts.status(id))
  return started.code === "connector_unavailable" ||
    started.code === "unknown_writer"
    ? apiError(503, "unavailable", "the mailbox is not connected")
    : apiError(409, "already_decided", "there is nothing to undo now")
}
