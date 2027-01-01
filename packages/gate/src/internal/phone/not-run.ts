import type { GateNotRunList } from "@eido/schemas"
import type { DatabaseSync } from "node:sqlite"
import type { Reply } from "../http"
import { approvedCopy } from "../altered-approval"
import { intentBindings } from "../connectors"
import { RENEWED, isAsApproved, partyOf } from "../intents"
import { sortActive } from "../mail-sort/runs"
import type { Clock } from "../sessions"
import { ALTERED_DISCARDED, RESOLVED_NOT_HAPPENED } from "../settled-reasons"
import { intentIn } from "../stored-intent"
import { isExecuting } from "./approvals"
import { notRunOutcome } from "./execution-outcome"
import { namedIn } from "./pending"
import type { PhoneState } from "./types"

/** The most rows the list carries (the response schema's `maxItems`); the newest attempts win. */
const LIMIT = 500

/**
 * How long a write that ran without asking stays listed. The owner approved the others, so those
 * stay until they are settled.
 */
const UNASKED_DAYS_MS = 7 * 24 * 60 * 60 * 1000

/**
 * The executor's audit actions that record an execution attempt (actor `executor`, target the
 * intent id): `execute`, `execute.started`, `execute.refused.<code>`, `execute.failed.<code>`,
 * `execute.outcome_unknown` and `alert.hash_mismatch`, the last being what a stored intent that
 * changed before it ran leaves. `undo.*` rows are a different write and are not attempts.
 */
const ATTEMPT =
  "a.actor = 'executor' AND (a.action = 'execute' OR a.action LIKE 'execute.%' OR a.action = 'alert.hash_mismatch')"

/**
 * Approvals, by passkey or by tap, no executor audit row exists for: the gate stopped between the approval and
 * the write, which a batch waiting its turn can meet. `claimed` says the write had been claimed,
 * so it may have been sent; without a claim nothing was.
 */
const NEVER_RECORDED = `SELECT i.id, i.kind, i.payload_json, p.decided_at AS ts,
   EXISTS (SELECT 1 FROM execution_attempts e
           WHERE e.intent_id = i.id AND e.direction = 'execute') AS claimed
 FROM intents i JOIN (
   SELECT intent_id, decided_at FROM approvals WHERE decision = 'approved' AND signature IS NOT NULL
   UNION ALL SELECT intent_id, decided_at FROM tap_approvals
 ) p ON p.intent_id = i.id
 WHERE i.tier = 'approval' AND i.state = 'approved' AND i.kind <> 'confirm.field'
   AND NOT EXISTS (
     SELECT 1 FROM audit_log a WHERE a.target = i.id AND ${ATTEMPT})
 ORDER BY p.decided_at DESC LIMIT ?`

/** The code in an attempt's action, or undefined for a success. */
function attemptCode(action: string): string | undefined {
  if (action === "execute") return undefined
  if (action === "alert.hash_mismatch") return "hash_mismatch"
  // The write was claimed and nothing after it was recorded: the gate stopped while it ran.
  if (action === "execute.started") return "outcome_unresolved"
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
  const intent = intentIn(payloadJson)
  if (intent === undefined) return undefined
  if ("connector" in intent) return intent.connector
  try {
    const bindings = intentBindings(db, kind)
    return bindings.length === 1 ? bindings[0]?.connector : undefined
  } catch {
    return undefined
  }
}

/**
 * The payload a row is named by: the stored one while it is what was approved, else the kept copy
 * of that, else none. An intent can be altered at any time, also after its write went out, and the
 * owner is asked about this name whether it happened, so the list never repeats an alteration.
 */
function namedBy(db: DatabaseSync, row: Record<string, unknown>): string {
  const id = String(row["id"])
  const json = String(row["payload_json"])
  if (isAsApproved(db, id, json)) return json
  const copy = approvedCopy(db, id)
  return copy.ok ? copy.json : ""
}

/**
 * Every write whose latest execution attempt did not complete, newest first: the approved ones,
 * and those of the last week that ran without asking. The latest attempt is read per intent from
 * the whole audit log, so the list does not depend on how far the audit page has been scrolled.
 * An intent that later executed has `executed` as its state and is left out, as is any intent
 * that is neither waiting to run again (`approved`) nor `failed`. An intent the owner answered
 * "it did not happen" for (#981) is `failed` with that answer on its history, so it is left out
 * too: the question is settled and nothing is waiting to run. So is an altered intent the owner
 * discarded, or whose approved version they put up again and that was decided: until then both
 * stay, so a cancelled passkey prompt loses nothing. One whose time was up before it ran is left
 * out once it was put up again. Each is named as the pending list names it: a to-do, reminder or
 * event by its title, a message by who it goes to and a file change by its file, since the owner
 * has to know which one to look for.
 */
export function notRunList(state: PhoneState, now: Clock): Reply {
  const unaskedSince = new Date(now().getTime() - UNASKED_DAYS_MS)
  const rows = state.db
    .prepare(
      `SELECT a.seq, a.ts, a.action, i.id, i.kind, i.state, i.payload_json
       FROM audit_log a JOIN intents i ON i.id = a.target
       WHERE ${ATTEMPT}
         AND (i.tier = 'approval' OR (i.tier = 'auto' AND a.ts >= ?))
         AND i.state IN ('approved', 'failed')
         AND NOT EXISTS (
           SELECT 1 FROM intent_events e
           WHERE e.intent_id = i.id
             AND e.reason IN ('${RESOLVED_NOT_HAPPENED}', '${ALTERED_DISCARDED}'))
         AND NOT EXISTS (
           SELECT 1 FROM altered_resends r JOIN intents n ON n.id = r.intent_id
           WHERE r.original_id = i.id AND n.state <> 'pending')
         AND NOT EXISTS (
           SELECT 1 FROM intents n JOIN intent_events e ON e.intent_id = n.id
           WHERE n.edited_from = i.id AND e.reason = '${RENEWED}')
         AND a.seq = (
           SELECT MAX(a.seq) FROM audit_log a
           WHERE a.target = i.id AND ${ATTEMPT})
       ORDER BY a.seq DESC LIMIT ?`
    )
    .all(unaskedSince.toISOString(), LIMIT)
  const items: GateNotRunList["items"] = []
  const add = (
    row: Record<string, unknown>,
    code: string,
    storedState: unknown
  ) => {
    const kind = String(row["kind"])
    const payloadJson = namedBy(state.db, row)
    const connector = connectorOf(state.db, kind, payloadJson)
    const id = String(row["id"])
    items.push({
      id,
      kind,
      party: partyOf(state.db, id),
      ...(connector === undefined ? {} : { connector }),
      ...namedIn(kind, payloadJson),
      outcome: notRunOutcome(code, storedState),
      code,
      at: String(row["ts"]),
    })
  }
  for (const row of rows) {
    const id = String(row["id"])
    const code = attemptCode(String(row["action"]))
    if (
      code === undefined ||
      sortActive(state.db, id) ||
      (code === "outcome_unresolved" && isExecuting(state.db, id))
    )
      continue
    add(row, code, row["state"])
  }
  for (const row of state.db.prepare(NEVER_RECORDED).all(LIMIT)) {
    const id = String(row["id"])
    if (isExecuting(state.db, id) || sortActive(state.db, id)) continue
    const code = row["claimed"] === 1 ? "outcome_unresolved" : "not_started"
    add(row, code, "approved")
  }
  items.sort((a, b) => b.at.localeCompare(a.at))
  return {
    status: 200,
    body: { items: items.slice(0, LIMIT) } satisfies GateNotRunList,
  }
}
