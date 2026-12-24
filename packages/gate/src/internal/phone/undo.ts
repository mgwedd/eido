import type { DatabaseSync } from "node:sqlite"
import { validateGateUndoRunRequest } from "@eido/schemas"
import type { GateUndoResult, GateUndoRunResult } from "@eido/schemas"
import type { ExecutionResult } from "../executor"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { BATCH_REPLY_MS, forAWhile } from "./batch"
import { notRunOutcome } from "./execution-outcome"
import { invalid, jsonBody } from "./shared"
import type { PhoneState } from "./types"

// Undo: one change, or the whole of a run (ADR 0023). A session is enough for both, because the
// executor runs only an inverse it stored itself, that is local and tells nobody.

const undoInFlight = new WeakMap<DatabaseSync, Set<string>>()

export async function undo(
  state: PhoneState,
  request: GateRequest,
  id: string,
  executeUndo?: (id: string) => Promise<ExecutionResult>
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  if (
    typeof body.value !== "object" ||
    body.value === null ||
    Array.isArray(body.value) ||
    Object.keys(body.value).length !== 0
  ) {
    return invalid("an empty undo request", ["expected an empty object"])
  }
  if (id.length > 64) {
    return apiError(400, "invalid_request", "the execution id is invalid")
  }
  if (executeUndo === undefined) {
    return apiError(503, "unavailable", "undo is not configured")
  }
  const claimed = claimUndos(state.db, [id])
  if (claimed.ids.length === 0) {
    return apiError(
      409,
      "already_decided",
      "this execution is already being undone"
    )
  }
  try {
    const outcome = await undoOne(state.db, id, executeUndo)
    if (outcome !== "undone") return UNDO_REFUSALS[outcome]
    const response: GateUndoResult = { id, undone: true }
    return { status: 200, body: response }
  } finally {
    claimed.release(id)
  }
}

/**
 * POST /executions/undo: takes back a whole run, each change through the same checks as its own
 * Undo. Newest first, so that where one to-do was changed twice each step finds what it expects.
 * One that cannot be undone does not stop the rest. The reply says how each stands, and does not
 * wait for a long run to finish.
 */
export async function undoRun(
  state: PhoneState,
  request: GateRequest,
  executeUndo?: (id: string) => Promise<ExecutionResult>,
  replyMs: number = BATCH_REPLY_MS
): Promise<Reply> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateGateUndoRunRequest(body.value)
  if (!checked.ok) return invalid("a list of changes", checked.errors)
  if (executeUndo === undefined)
    return apiError(503, "unavailable", "undo is not configured")
  const ids = [...new Set(checked.value.ids)]
  const madeAt = state.db.prepare(
    "SELECT audit_seq FROM executions WHERE intent_id = ?"
  )
  const seq = new Map(
    ids.map((id) => [id, Number(madeAt.get(id)?.["audit_seq"] ?? 0)])
  )
  const claimed = claimUndos(
    state.db,
    [...ids].sort((a, b) => (seq.get(b) ?? 0) - (seq.get(a) ?? 0))
  )
  const outcomes = new Map<string, UndoOutcome>()
  const work = async () => {
    try {
      for (const id of claimed.ids) {
        outcomes.set(id, await undoOne(state.db, id, executeUndo))
        claimed.release(id)
      }
    } finally {
      for (const id of claimed.ids) claimed.release(id)
    }
  }
  await forAWhile(work(), replyMs)
  const result: GateUndoRunResult = {
    items: ids.map((id) => ({ id, outcome: shown(outcomes.get(id)) })),
  }
  return { status: 200, body: result }
}

type UndoOutcome =
  | "undone"
  | "already_undone"
  | "not_found"
  | "cannot"
  | "unavailable"
  | "unknown"

const shown = (
  outcome: UndoOutcome | undefined
): GateUndoRunResult["items"][number]["outcome"] =>
  outcome === undefined
    ? "running"
    : outcome === "not_found"
      ? "cannot"
      : outcome

const UNDO_REFUSALS: Readonly<Record<Exclude<UndoOutcome, "undone">, Reply>> = {
  already_undone: apiError(
    409,
    "already_decided",
    "this execution has already been undone"
  ),
  not_found: apiError(404, "not_found", "no such execution"),
  unknown: apiError(
    503,
    "unavailable",
    "the undo may have run; its outcome is unknown"
  ),
  unavailable: apiError(503, "unavailable", "undo could not be completed"),
  cannot: apiError(409, "already_decided", "this execution cannot be undone"),
}

/** Takes the undos nobody is doing yet, in this order, until each is released. */
function claimUndos(
  db: DatabaseSync,
  ids: readonly string[]
): { ids: string[]; release: (id: string) => void } {
  const active = undoInFlight.get(db) ?? new Set<string>()
  undoInFlight.set(db, active)
  const free = ids.filter((id) => !active.has(id))
  for (const id of free) active.add(id)
  return {
    ids: free,
    release: (id) => {
      active.delete(id)
      if (active.size === 0) undoInFlight.delete(db)
    },
  }
}

/** Undoes one change the caller has claimed. Never throws. */
async function undoOne(
  db: DatabaseSync,
  id: string,
  executeUndo: (id: string) => Promise<ExecutionResult>
): Promise<UndoOutcome> {
  if (
    db.prepare("SELECT 1 FROM execution_undos WHERE intent_id=?").get(id) !==
    undefined
  )
    return "already_undone"
  let result: ExecutionResult
  try {
    result = await executeUndo(id)
  } catch {
    return "unknown"
  }
  if (result.ok) return "undone"
  if (result.code === "not_found") return "not_found"
  // The undo may have run: the same rule that reports an execute as `unknown` (#922). It is never
  // "cannot be undone", which tells the owner nothing moved; the claim is kept, so a retry answers
  // the same and the attempt is never repeated.
  if (notRunOutcome(result.code, null) === "unknown") return "unknown"
  return result.code === "upstream_error" ||
    result.code === "session_unavailable" ||
    result.code === "connector_unavailable" ||
    result.code === "connector_misconfigured" ||
    result.code === "unknown_writer"
    ? "unavailable"
    : "cannot"
}
