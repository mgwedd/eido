import type { DatabaseSync } from "node:sqlite"
import { validateGateUndoRunRequest } from "@eido/schemas"
import type {
  GateApiError,
  GateUndoResult,
  GateUndoRunResult,
} from "@eido/schemas"
import type { ExecutionResult } from "../executor"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { heldBefore } from "../things/things-undo"
import { isSort } from "./approvals"
import { notRunOutcome } from "./execution-outcome"
import { forAWhile, REPLY_WAIT_MS } from "./reply-wait"
import { invalid, jsonBody } from "./shared"
import type { PhoneState } from "./types"

// Undo: one change, or the whole of a run (ADR 0023). A session is enough for both, because the
// executor runs only an inverse it stored itself, that is local and tells nobody.

const undoInFlight = new WeakMap<DatabaseSync, Set<string>>()

export async function undo(
  state: PhoneState,
  request: GateRequest,
  id: string,
  executeUndo?: (id: string) => Promise<ExecutionResult>,
  replyMs?: number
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
    const undoing = undoOne(state.db, id, executeUndo)
    // Putting an inbox back can take minutes; the undo goes on after the reply.
    const ended = isSort(state.db, id)
      ? await forAWhile(undoing, replyMs)
      : await undoing
    if (ended === undefined) {
      const response: GateUndoResult = { id, undone: false }
      return { status: 200, body: response }
    }
    const { outcome, ...rest } = ended
    if (outcome === "undone") {
      const response: GateUndoResult = { id, undone: true, ...rest }
      return { status: 200, body: response }
    }
    if (rest.notPutBack === undefined) return UNDO_REFUSALS[outcome]
    const changed: GateApiError = {
      code: "changed_since",
      notPutBack: rest.notPutBack,
      message: "it was changed again since, so eido left it as it is",
    }
    return { status: 409, body: changed }
  } finally {
    claimed.release(id)
  }
}

/**
 * POST /executions/undo: takes back a whole run, each change through the same checks as its own
 * Undo. Newest first, so that where one to-do was changed twice each step finds what it expects.
 * One that cannot be undone does not stop the rest, and a cleared inbox is put back beside them,
 * since that can take minutes. The reply says how each stands, and does not wait for a long run to
 * finish.
 */
export async function undoRun(
  state: PhoneState,
  request: GateRequest,
  executeUndo?: (id: string) => Promise<ExecutionResult>,
  replyMs: number = REPLY_WAIT_MS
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
  const outcomes = new Map<string, Undone>()
  const inOrder = async (some: readonly string[]) => {
    try {
      for (const id of some) {
        outcomes.set(id, await undoOne(state.db, id, executeUndo))
        claimed.release(id)
      }
    } finally {
      for (const id of some) claimed.release(id)
    }
  }
  const work = () =>
    Promise.all([
      inOrder(claimed.ids.filter((id) => !isSort(state.db, id))),
      ...claimed.ids
        .filter((id) => isSort(state.db, id))
        .map((id) => inOrder([id])),
    ])
  await forAWhile(work(), replyMs)
  const result: GateUndoRunResult = {
    items: ids.map((id) => {
      const { outcome, ...rest } = outcomes.get(id) ?? {}
      return { id, outcome: shown(outcome), ...rest }
    }),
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

/** How one undo ended, and what of the item it left as it is. */
type Undone = { outcome: UndoOutcome; notPutBack?: NotPutBack }
type NotPutBack = NonNullable<GateUndoResult["notPutBack"]>

/** The parts an undo left, each with what stood there before, for the owner alone. */
function leftAsIs(
  db: DatabaseSync,
  id: string,
  fields: unknown
): Pick<Undone, "notPutBack"> {
  if (!Array.isArray(fields) || fields.length === 0) return {}
  const stored = db
    .prepare("SELECT inverse_op FROM executions WHERE intent_id = ?")
    .get(id)?.["inverse_op"]
  if (typeof stored !== "string") return {}
  const [first, ...rest] = heldBefore(JSON.parse(stored), fields)
  return first === undefined ? {} : { notPutBack: [first, ...rest] }
}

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
): Promise<Undone> {
  if (
    db.prepare("SELECT 1 FROM execution_undos WHERE intent_id=?").get(id) !==
    undefined
  )
    return { outcome: "already_undone" }
  let result: ExecutionResult
  try {
    result = await executeUndo(id)
  } catch {
    return { outcome: "unknown" }
  }
  if (result.ok)
    return {
      outcome: "undone",
      ...leftAsIs(
        db,
        id,
        typeof result.result === "object" &&
          result.result !== null &&
          "notPutBack" in result.result
          ? result.result.notPutBack
          : undefined
      ),
    }
  return {
    outcome: refusedAs(result.code),
    ...leftAsIs(db, id, result.notPutBack),
  }
}

function refusedAs(code: string): Exclude<UndoOutcome, "undone"> {
  if (code === "not_found") return "not_found"
  // The undo may have run: the same rule that reports an execute as `unknown` (#922). It is never
  // "cannot be undone", which tells the owner nothing moved; the claim is kept, so a retry answers
  // the same and the attempt is never repeated.
  if (notRunOutcome(code, null) === "unknown") return "unknown"
  return code === "upstream_error" ||
    code === "session_unavailable" ||
    code === "connector_unavailable" ||
    code === "connector_misconfigured" ||
    code === "item_unreadable" ||
    code === "unknown_writer"
    ? "unavailable"
    : "cannot"
}
