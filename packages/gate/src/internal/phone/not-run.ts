import { validateIntent } from "@eido/schemas"
import type { GateNotRunList } from "@eido/schemas"
import type { DatabaseSync } from "node:sqlite"
import type { Reply } from "../http"
import { intentBindings } from "../connectors"
import { RESOLVED_NOT_HAPPENED } from "../resolve-unknown"
import { isExecuting } from "./approvals"
import { notRunOutcome } from "./execution-outcome"
import type { PhoneState } from "./types"

/** The most rows the list carries (the response schema's `maxItems`); the newest attempts win. */
const LIMIT = 500

/**
 * The executor's audit actions that record an execution attempt (actor `executor`, target the
 * intent id): `execute`, `execute.refused.<code>`, `execute.failed.<code>`,
 * `execute.outcome_unknown` and `alert.hash_mismatch`, the last being what a stored intent that
 * changed before it ran leaves. `undo.*` rows are a different write and are not attempts.
 */
const ATTEMPT =
  "a.actor = 'executor' AND (a.action = 'execute' OR a.action LIKE 'execute.%' OR a.action = 'alert.hash_mismatch')"

/**
 * Signed approvals no executor audit row exists for: the gate stopped between the approval and
 * the write, which a batch waiting its turn can meet. `claimed` says the write had been claimed,
 * so it may have been sent; without a claim nothing was.
 */
const NEVER_RECORDED = `SELECT i.id, i.kind, i.payload_json, p.decided_at AS ts,
   EXISTS (SELECT 1 FROM execution_attempts e
           WHERE e.intent_id = i.id AND e.direction = 'execute') AS claimed
 FROM intents i JOIN approvals p ON p.intent_id = i.id
 WHERE i.tier = 'approval' AND i.state = 'approved'
   AND p.decision = 'approved' AND p.signature IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM audit_log a WHERE a.target = i.id AND ${ATTEMPT})
 ORDER BY p.decided_at DESC LIMIT ?`

/** The code in an attempt's action, or undefined for a success. */
function attemptCode(action: string): string | undefined {
  if (action === "execute") return undefined
  if (action === "alert.hash_mismatch") return "hash_mismatch"
  if (action === "execute.outcome_unknown") return "outcome_unknown"
  return /^execute\.(?:refused|failed)\.(.+)$/.exec(action)?.[1]
}

/**
 * The connector an approved write goes through: the one its payload names, else the only enabled
 * connector that binds its kind. Undefined when neither holds, or the stored payload no longer
 * checks out; the list still carries the row, since the owner needs to see that it did not run.
 */
function connectorOf(
  db: DatabaseSync,
  kind: string,
  payloadJson: string
): string | undefined {
  try {
    const checked = validateIntent(JSON.parse(payloadJson))
    if (checked.ok && "connector" in checked.value)
      return checked.value.connector
    const bindings = intentBindings(db, kind)
    return bindings.length === 1 ? bindings[0]?.connector : undefined
  } catch {
    return undefined
  }
}

/**
 * Every approved write whose latest execution attempt did not complete, newest first. The latest
 * attempt is read per intent from the whole audit log, so the list does not depend on how far the
 * audit page has been scrolled. An intent that later executed has `executed` as its state and is
 * left out, as is any intent that is neither waiting to run again (`approved`) nor `failed`. An
 * intent the owner answered "it did not happen" for (#981) is `failed` with that answer on its
 * history, so it is left out too: the question is settled and nothing is waiting to run.
 */
export function notRunList(state: PhoneState): Reply {
  const rows = state.db
    .prepare(
      `SELECT a.seq, a.ts, a.action, i.id, i.kind, i.state, i.payload_json
       FROM audit_log a JOIN intents i ON i.id = a.target
       WHERE ${ATTEMPT}
         AND i.tier = 'approval' AND i.state IN ('approved', 'failed')
         AND NOT EXISTS (
           SELECT 1 FROM intent_events e
           WHERE e.intent_id = i.id AND e.reason = '${RESOLVED_NOT_HAPPENED}')
         AND a.seq = (
           SELECT MAX(a.seq) FROM audit_log a
           WHERE a.target = i.id AND ${ATTEMPT})
       ORDER BY a.seq DESC LIMIT ?`
    )
    .all(LIMIT)
  const items: GateNotRunList["items"] = []
  const add = (
    row: Record<string, unknown>,
    code: string,
    storedState: unknown
  ) => {
    const kind = String(row["kind"])
    const connector = connectorOf(state.db, kind, String(row["payload_json"]))
    items.push({
      id: String(row["id"]),
      kind,
      ...(connector === undefined ? {} : { connector }),
      outcome: notRunOutcome(code, storedState),
      code,
      at: String(row["ts"]),
    })
  }
  for (const row of rows) {
    const code = attemptCode(String(row["action"]))
    if (code !== undefined) add(row, code, row["state"])
  }
  for (const row of state.db.prepare(NEVER_RECORDED).all(LIMIT)) {
    if (isExecuting(state.db, String(row["id"]))) continue
    const code = row["claimed"] === 1 ? "outcome_unresolved" : "not_started"
    add(row, code, "approved")
  }
  items.sort((a, b) => b.at.localeCompare(a.at))
  return {
    status: 200,
    body: { items: items.slice(0, LIMIT) } satisfies GateNotRunList,
  }
}
