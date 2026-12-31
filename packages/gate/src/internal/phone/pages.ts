import type { DatabaseSync } from "node:sqlite"
import {
  GATE_AUDIT_READ_ACTIONS,
  gateAuditDisplayActor,
  validateGateAuditPageRequest,
} from "@eido/schemas"
import type {
  GateAccessGroup,
  GateAuditActor,
  GateAuditPage,
  GatePasskeyList,
} from "@eido/schemas"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { listPasskeys } from "../credentials"
import { readBackupStatus } from "../backup-status"
import { accessLayers } from "../access/layers"
import {
  describeCall,
  describeIntent,
  describeTransition,
} from "../audit-description"
import type { StoredCall } from "../audit-description"
import { UNDOABLE_KINDS } from "../decisions/places"
import { isUnsafeInverse } from "../executor"
import { sessionCredential, sessionToken } from "../sessions"
import type { Clock } from "../sessions"
import { intactIntent, isIntact } from "../stored-intent"
import type { MailSorts } from "../mail-sort/run"
import { runFinder } from "./activity-runs"
import type { ChangeQuery } from "./activity-runs"
import { displayOfChange } from "./pending"
import type { PhoneState } from "./types"

/**
 * The actor of a stored row. The log is append-only, so a row keeps whatever actor it was written
 * with: `admin` is the owner at the Mac, which `connector.connected` rows carried before they said
 * `owner`. Any other unknown actor reads as the gate, so one row never fails the page.
 */
function auditActor(value: string): GateAuditActor {
  switch (value) {
    case "data-plane":
    case "policy":
    case "approver":
    case "executor":
    case "system":
    case "owner":
    case "gate":
      return value
    case "admin":
      return "owner"
    default:
      return "gate"
  }
}

/**
 * Whether the executor refuses the stored inverse of this execution on every attempt (#851), by the
 * executor's own rule. An execution whose recorded intent no longer checks out is refused too
 * (`hash_mismatch`), so neither is offered.
 */
function undoAlwaysRefused(row: Record<string, unknown>): boolean {
  const inverse = row["inverse_op"]
  const original = intactIntent(row)
  return (
    original === undefined ||
    typeof inverse !== "string" ||
    isUnsafeInverse(original, JSON.parse(inverse))
  )
}

// An Undo attempt is claimed once and never repeated (the executor answers `outcome_unresolved`
// to every retry), so a claimed attempt without a result is not offered again. A refusal the
// executor makes before claiming (its `UNCLAIMED_UNDO_REFUSALS`) leaves no attempt row, so Undo
// stays offered and a retry can succeed (#846).
const UNDOABLE = UNDOABLE_KINDS.map((kind) => `'${kind}'`).join(", ")
const COLUMNS = `a.seq, a.ts, a.actor, a.action, a.target, a.detail_hash,
  (EXISTS (
    SELECT 1 FROM tap_approvals p JOIN intents i ON i.id = p.intent_id
    WHERE p.intent_id = a.target AND p.payload_hash = i.payload_hash AND p.decided_at <= a.ts
  ) OR EXISTS (
    SELECT 1 FROM approvals p
    JOIN approval_nonces n ON n.nonce = p.nonce AND n.intent_id = p.intent_id
    JOIN credentials c ON c.credential_id = p.credential_id
    JOIN intents i ON i.id = p.intent_id
    WHERE p.intent_id = a.target AND p.decision = 'approved'
      AND p.signature IS NOT NULL AND p.bundle_hash = i.payload_hash
      AND n.used_at IS NOT NULL
      AND (c.revoked_at IS NULL OR c.revoked_at >= p.decided_at)
      AND p.decided_at <= a.ts
  )) AS approved,
  CASE WHEN u.intent_id IS NOT NULL THEN 'done'
       WHEN t.intent_id IS NOT NULL THEN 'none'
       WHEN e.inverse_op IS NOT NULL AND (i.tier = 'auto' OR (i.tier = 'approval' AND i.kind IN (${UNDOABLE}))) THEN 'available'
       ELSE 'none' END AS undo,
  e.inverse_op AS inverse_op, i.payload_json AS payload_json, i.payload_hash AS payload_hash,
  e.result AS result, CASE WHEN i.kind = 'email.sort' THEN i.id END AS sort_id,
  v.to_state AS to_state, v.reason AS reason,
  n.kind AS named_kind, n.payload_json AS named_payload, n.payload_hash AS named_hash, c.audit_seq AS change_seq,
  q.party AS call_party, q.outcome AS call_outcome, q.items AS call_items,
  q.hidden AS call_hidden, q.rules AS call_rules, q.started_seq AS call_started,
  w.outcome AS call_end`

/**
 * The records of an execution (`e`) and of an intent's state change that a row (`a`) belongs to, and
 * the intent the row is about (`n`), with where it was carried out (`c`), whatever the row says
 * happened to it. Then the question to an outside AI that the row stands for (`q`), and how that
 * one ended (`w`).
 */
const RECORDS = `LEFT JOIN execution_undos u ON u.intent_id = e.intent_id
  LEFT JOIN execution_attempts t ON t.intent_id = e.intent_id AND t.direction = 'undo'
  LEFT JOIN intents i ON i.id = e.intent_id
  LEFT JOIN intent_events v ON v.audit_seq = a.seq
  LEFT JOIN intents n ON n.id = a.target
  LEFT JOIN executions c ON c.intent_id = a.target
  LEFT JOIN inference_remote_calls q ON q.audit_seq = a.seq
  LEFT JOIN inference_remote_calls w ON w.started_seq = a.seq`

const LOG = `audit_log a LEFT JOIN executions e ON e.audit_seq = a.seq ${RECORDS}`

/** What the change a row is about was made to. A payload altered since names nothing. */
function namedAs(
  row: Record<string, unknown>
): ReturnType<typeof displayOfChange> {
  const payload = row["named_payload"]
  return displayOfChange(
    String(row["named_kind"]),
    isIntact(payload, row["named_hash"]) ? payload : "",
    row["inverse_op"]
  )
}

/**
 * The rows of each view, and the column they are paged by. Neither view scans the reads it leaves
 * out, however many there are: `actions` repeats the condition of the partial index
 * `audit_log_actions` word for word, and `automatic` starts from the executions (the CROSS JOIN
 * keeps that order).
 */
const VIEWS = {
  all: { from: LOG, where: "TRUE", seq: "a.seq" },
  actions: {
    from: LOG,
    where: `a.action NOT IN (${GATE_AUDIT_READ_ACTIONS.map((action) => `'${action}'`).join(", ")})`,
    seq: "a.seq",
  },
  automatic: {
    from: `executions e CROSS JOIN audit_log a ON a.seq = e.audit_seq ${RECORDS}`,
    where: `i.tier = 'auto' AND (u.intent_id IS NOT NULL
      OR (e.inverse_op IS NOT NULL AND t.intent_id IS NULL))`,
    seq: "e.audit_seq",
  },
} as const

/** The query for one page of a view; its last parameter is the `before` cursor when `paged`. */
export function auditPageSql(view: keyof typeof VIEWS, paged: boolean): string {
  const { from, where, seq } = VIEWS[view]
  return `SELECT ${COLUMNS} FROM ${from}
    WHERE ${where}${paged ? ` AND ${seq} < ?` : ""} ORDER BY ${seq} DESC`
}

const CHANGES = `SELECT ${COLUMNS} FROM executions e CROSS JOIN audit_log a ON a.seq = e.audit_seq ${RECORDS}`
/** The changes that were made, each by its own row, around one place in the log. */
export const changeQuery = (sorts: MailSorts | undefined): ChangeQuery => ({
  before: `${CHANGES} WHERE e.audit_seq < ? ORDER BY e.audit_seq DESC`,
  after: `${CHANGES} WHERE e.audit_seq > ? ORDER BY e.audit_seq`,
  undoOf: (row) => undoState(row, sorts),
  titleOf: (row) => namedAs(row).title,
})

/** These changes, newest first, before a place in the log. */
const CHANGES_OF = `${CHANGES} WHERE e.intent_id IN (SELECT value FROM json_each(?))
  AND e.audit_seq < ? ORDER BY e.audit_seq DESC`

/** Every change in the run a change belongs to, or that one alone. */
function changesOf(
  db: DatabaseSync,
  finder: ReturnType<typeof runFinder>,
  id: string
): readonly string[] {
  const seq = db
    .prepare("SELECT audit_seq FROM executions WHERE intent_id = ?")
    .get(id)?.["audit_seq"]
  if (seq === undefined) return []
  const run = finder.runOf(Number(seq))
  return run === undefined ? [id] : finder.changesIn(run)
}

/** Whether the change a row is about can be undone now. */
function undoState(
  row: Record<string, unknown>,
  sorts: MailSorts | undefined
): GateAuditPage["entries"][number]["undo"] {
  const state = row["undo"]
  if (state !== "available" && state !== "done" && state !== "none") {
    throw new Error("stored undo state is not recognized")
  }
  const sortId = row["sort_id"]
  if (typeof sortId === "string" && state !== "done")
    return sorts?.undoable(sortId) === true ? "available" : "none"
  return state === "available" && undoAlwaysRefused(row) ? "none" : state
}

/** The question to an outside AI a row stands for; none for one from before the access rules. */
function callOf(row: Record<string, unknown>): StoredCall | undefined {
  const party = row["call_party"]
  const end = row["call_end"]
  return typeof party !== "string"
    ? undefined
    : {
        party,
        outcome: String(row["call_outcome"]),
        items: Number(row["call_items"]),
        hidden: Number(row["call_hidden"]),
        rules: String(row["call_rules"]),
        isEnd: row["call_started"] !== null,
        end: typeof end === "string" ? end : undefined,
      }
}

/**
 * Who a row is by, as the owner reads it. A question goes to an outside AI only when they typed
 * one, so it is never something eido did on its own; that it was refused is the gate's doing.
 */
function displayActorOf(
  actor: GateAuditActor,
  approved: boolean,
  call: StoredCall | undefined
): GateAuditPage["entries"][number]["displayActor"] {
  if (call === undefined) return gateAuditDisplayActor(actor, approved)
  return call.isEnd || call.outcome.startsWith("refused:") ? "gate" : "you"
}

function auditEntry(
  row: Record<string, unknown>,
  groups: () => readonly GateAccessGroup[],
  sorts: MailSorts | undefined
): GateAuditPage["entries"][number] {
  const call = callOf(row)
  const actor = auditActor(String(row["actor"]))
  const action = String(row["action"])
  const payload = row["payload_json"]
  const result = row["result"]
  const toState = row["to_state"]
  const description =
    typeof payload === "string"
      ? isIntact(payload, row["payload_hash"])
        ? describeIntent(
            payload,
            typeof result === "string" ? result : undefined
          )
        : undefined
      : action === "intent.transition" && typeof toState === "string"
        ? describeTransition(toState, actor, row["reason"])
        : call === undefined
          ? undefined
          : describeCall(call, groups)
  return {
    seq: Number(row["seq"]),
    ts: String(row["ts"]),
    actor,
    displayActor: displayActorOf(actor, Number(row["approved"]) === 1, call),
    action,
    target: String(row["target"]),
    detailHash: String(row["detail_hash"]),
    undo: undoState(row, sorts),
    ...(description === undefined ? {} : { description }),
    ...namedAs(row),
  }
}

export function auditPage(state: PhoneState, request: GateRequest): Reply {
  const invalid = (message = "invalid audit page query") =>
    apiError(400, "invalid_request", message)
  const raw: Record<string, unknown> = {}
  for (const key of new Set([...request.query.keys()])) {
    const value = request.query.get(key)
    if (value === null || request.query.getAll(key).length !== 1)
      return invalid()
    if (key === "view" || key === "run") raw[key] = value
    else if ((key === "before" || key === "limit") && /^\d+$/.test(value))
      raw[key] = Number(value)
    else return invalid()
  }
  const checked = validateGateAuditPageRequest(raw)
  if (!checked.ok) return invalid(checked.errors[0])
  const { before, limit = 50, view = "all", run: asked } = checked.value
  if (asked !== undefined && view !== "all") return invalid()
  const entries: GateAuditPage["entries"] = []
  const finder = runFinder(state.db, changeQuery(state.mailSorts))
  let known: readonly GateAccessGroup[] | undefined
  const groups = () =>
    (known ??= accessLayers(state.db).flatMap((layer) => layer.groups))
  const rows =
    asked === undefined
      ? state.db
          .prepare(auditPageSql(view, before !== undefined))
          .iterate(...(before === undefined ? [] : [before]))
      : state.db
          .prepare(CHANGES_OF)
          .iterate(
            JSON.stringify(changesOf(state.db, finder, asked)),
            before ?? Number.MAX_SAFE_INTEGER
          )
  let hasMore = false
  // One row past the page says whether there is another page. Rows are read one at a time because
  // an undo the executor always refuses is only found here, and `automatic` leaves it out.
  for (const row of rows) {
    const entry = auditEntry(row, groups, state.mailSorts)
    if (view === "automatic" && entry.undo === "none") continue
    if (entries.length === limit) {
      hasMore = true
      break
    }
    const change = row["change_seq"]
    const run = change === null ? undefined : finder.runOf(Number(change))
    entries.push(run === undefined ? entry : { ...entry, run: run.id })
  }
  const lastEntry = entries.at(-1)
  const runs = finder.runs()
  const body: GateAuditPage = {
    entries,
    ...(runs.length === 0 ? {} : { runs }),
    ...(hasMore && lastEntry !== undefined
      ? { nextBefore: lastEntry.seq }
      : {}),
  }
  return { status: 200, body }
}

export function backupStatusRoute(state: PhoneState, now: Clock): Reply {
  const body = readBackupStatus(state.backupStampPath, now)
  return { status: 200, body }
}

export function passkeyList(
  state: PhoneState,
  request: GateRequest,
  now: Clock
): Reply {
  const current = sessionCredential(
    state.db,
    sessionToken(request.headers.cookie),
    now
  )
  const body: GatePasskeyList = { passkeys: listPasskeys(state.db, current) }
  return { status: 200, body }
}
