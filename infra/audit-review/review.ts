// The dogfood-week audit review (#1094, checks 1 to 7 of #41). It reads copies of the gate's
// control database and the data plane's database, both opened read-only, and returns counts,
// categories, reason codes and timings. It never copies a payload, message id, address or any
// other text out of a database: every string in a report is a fixed word of this file, a
// sanitised reason code, a connector action name or a calendar day.
//
// The gate's row and payload hashes are restated here (infra may not import gate internals) and
// pinned to independent literals in review.test.ts.
import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import type { SQLOutputValue } from "node:sqlite"
import { confirmFor, KIND_ACCESS } from "@eido/schemas"

import { verifyAuditChain, type ChainResult } from "../backup/audit-chain.ts"

/** Largest number of approvals the owner gave inside one window this long. */
export const BURST_WINDOW_SECONDS = 60

/** Gmail's connector name in intents and its `documents.source` in the index. */
const GMAIL = "gmail"

export type Counts = Readonly<Record<string, number>>

/** A fact the databases do not store, so the review says so instead of guessing. */
export type Unavailable = { item: string; reason: string }

export type Report = {
  /** Check 1. */
  chain: ChainResult
  /** Check 2: executed external writes, and how many fail each mapping rule (by rule code). */
  writes: { executed: number; violations: Counts }
  /** Check 3: executed writes whose recorded payload hash differs from the approved one. */
  payloads: { checked: number; mismatches: Counts }
  /** Check 4. */
  counts: {
    byTierAndState: { tier: string; state: string; count: number }[]
    /** `approved` with the passkey, `tapped` with a tap (ADR 0023). */
    decisions: { approved: number; tapped: number; rejected: number }
    rejectedByReason: Counts
    edited: number
    executed: number
    failed: number
    undone: number
  }
  /** Check 5: approvals given per UTC day, and the densest cluster of them. */
  approvals: {
    perDay: { day: string; count: number }[]
    undated: number
    largestBurst: {
      count: number
      windowSeconds: number
      startedAt: string | null
    }
  }
  /** Check 6. */
  health: {
    openBreakersNow: number
    disabledByAction: Counts
    unavailable: Unavailable[]
  }
  /** Check 7. */
  markRead: {
    executed: number
    withActivityRow: number
    undoDone: number
    undoAvailable: number
    withoutUndo: number
    unreadable: number
    messages: number
    missingFromIndex: number
    unavailable: Unavailable[]
  }
  /** The checks among 1, 2, 3 and 7 that failed; the CLI exits non-zero when this is not empty. */
  failed: (1 | 2 | 3 | 7)[]
}

// --- reading values out of rows ---------------------------------------------------------------

const toNumber = (value: SQLOutputValue | undefined): number =>
  typeof value === "number"
    ? value
    : typeof value === "bigint"
      ? Number(value)
      : Number.NaN

const toText = (value: SQLOutputValue | undefined): string | null =>
  typeof value === "string" ? value : null

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const bump = (counts: Record<string, number>, key: string, by = 1): void => {
  counts[key] = (counts[key] ?? 0) + by
}

const total = (counts: Counts): number =>
  Object.values(counts).reduce((sum, n) => sum + n, 0)

/** A reason code is a short lowercase word; anything else could be free text and is not shown. */
const REASON_CODE = /^[a-z][a-z0-9_.-]{0,63}$/
const reasonCode = (value: string | null): string =>
  value === null ? "none" : REASON_CODE.test(value) ? value : "other"

/** Open a database file read-only: the review can read it and cannot change it. */
export function openReadOnly(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true })
}

// --- hashes the gate computes -----------------------------------------------------------------

const sha256 = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex")

/**
 * The hash of an intent transition's audit detail: the RFC 8785 canonical form of
 * `{from, to, reason, payload_hash}`. Its keys sort as below and its values are strings or null,
 * so the canonical form is this JSON.
 */
function transitionDetail(
  from: string | null,
  to: string,
  reason: string | null,
  payloadHash: string
): string {
  return sha256(
    `{"from":${JSON.stringify(from)},"payload_hash":${JSON.stringify(payloadHash)},"reason":${JSON.stringify(reason)},"to":${JSON.stringify(to)}}`
  )
}

// --- checks on the control database -----------------------------------------------------------

type ExecutedRow = {
  intentId: string
  inverse: string | null
  auditSeq: number
  kind: string | null
  tier: string | null
  state: string | null
  payloadJson: string | null
  payloadHash: string | null
  party: string | null
  /** Whether its material tried to give eido orders. */
  flagged: boolean
  /** The owner's session changed what was proposed. */
  edited: boolean
  /** The hash of what the owner approved with a tap. */
  tapHash: string | null
  /** Whether the gate recorded that the email rules let exactly this one go. */
  letGo: boolean
  decision: string | null
  signed: boolean
  bundleHash: string | null
  auditAction: string | null
  auditTarget: string | null
  undone: boolean
}

type Tap = { intentId: string; hash: string; at: string }

/** The approvals by tap. A copy from before eido took any has no such table. */
function taps(db: DatabaseSync): Tap[] {
  const kept = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tap_approvals'"
    )
    .get()
  return kept === undefined
    ? []
    : db
        .prepare(
          "SELECT intent_id, payload_hash, decided_at FROM tap_approvals"
        )
        .all()
        .map((r) => ({
          intentId: toText(r["intent_id"]) ?? "",
          hash: toText(r["payload_hash"]) ?? "",
          at: toText(r["decided_at"]) ?? "",
        }))
}

function executedRows(db: DatabaseSync, tapped: readonly Tap[]): ExecutedRow[] {
  const tapOf = new Map(tapped.map((tap) => [tap.intentId, tap.hash]))
  const mark = db.prepare(
    `SELECT 1 FROM audit_log WHERE target = ? AND actor = 'policy'
       AND substr(action, 1, 18) = 'intent.email_rule.' AND detail_hash = ?`
  )
  return db
    .prepare(
      `SELECT i.*, e.intent_id, e.inverse_op, e.audit_seq,
              ap.decision, ap.signature, ap.bundle_hash,
              a.action AS audit_action, a.target AS audit_target,
              u.intent_id AS undone
         FROM executions e
         LEFT JOIN intents i ON i.id = e.intent_id
         LEFT JOIN approvals ap ON ap.intent_id = e.intent_id
         LEFT JOIN audit_log a ON a.seq = e.audit_seq
         LEFT JOIN execution_undos u ON u.intent_id = e.intent_id
        ORDER BY e.audit_seq`
    )
    .all()
    .map((r) => ({
      intentId: toText(r["intent_id"]) ?? "",
      inverse: toText(r["inverse_op"]),
      auditSeq: toNumber(r["audit_seq"]),
      kind: toText(r["kind"]),
      tier: toText(r["tier"]),
      state: toText(r["state"]),
      payloadJson: toText(r["payload_json"]),
      payloadHash: toText(r["payload_hash"]),
      party: toText(r["party"]),
      flagged: toText(r["injection_reasons_json"]) !== null,
      edited: toText(r["edited_from"]) !== null,
      tapHash: tapOf.get(toText(r["intent_id"]) ?? "") ?? null,
      letGo:
        mark.get(
          r["intent_id"] ?? null,
          sha256(
            `{"payload_hash":${JSON.stringify(toText(r["payload_hash"]))}}`
          )
        ) !== undefined,
      decision: toText(r["decision"]),
      signed: toText(r["signature"]) !== null,
      bundleHash: toText(r["bundle_hash"]),
      auditAction: toText(r["audit_action"]),
      auditTarget: toText(r["audit_target"]),
      undone: toText(r["undone"]) !== null,
    }))
}

/** How a kind may run without asking for whoever proposed it; undefined when it may not. */
function unasked(row: ExecutedRow): "runs" | "rules" | undefined {
  const access = Object.entries(KIND_ACCESS).find(
    ([kind]) => kind === row.kind
  )?.[1]
  if (access === undefined) return undefined
  // A step from before the gate stored who proposed it may be anyone's.
  return row.party === null
    ? Object.values(access.unasked)[0]
    : Object.hasOwn(access.unasked, row.party)
      ? access.unasked[row.party]
      : undefined
}

/**
 * What is wrong with how an executed write was let go, if anything (ADR 0023). One that waited has
 * the owner's signature, or their tap where one is enough for its kind. One that did not is a kind
 * its proposer may run unasked: an email with the gate's record that the email rules let it go, or
 * anything else with an inverse. A Things change may have none, since some prior states cannot be
 * put back.
 */
function letGoProblem(row: ExecutedRow): string | undefined {
  if (row.tier === "forbidden") return "forbidden_tier"
  if (row.tier === "approval") {
    if (row.decision === "approved" && row.signed) return undefined
    if (row.tapHash === null) return "no_approval"
    return confirmFor(row.kind ?? "", row.flagged, row.edited) === "tap"
      ? undefined
      : "tap_not_enough"
  }
  const how = unasked(row)
  if (how === undefined) return "auto_not_allowed"
  if (how === "rules") return row.letGo ? undefined : "auto_without_rule"
  return row.inverse === null && row.kind?.startsWith("things.") !== true
    ? "auto_without_inverse"
    : undefined
}

/** Check 2: each executed write was let go as its kind has to be, and is on record. */
function writeViolations(db: DatabaseSync, rows: readonly ExecutedRow[]) {
  const violations: Record<string, number> = {}
  for (const row of rows) {
    if (row.tier === null) {
      bump(violations, "no_intent")
      continue
    }
    if (row.state === "rejected" || row.decision === "rejected")
      bump(violations, "rejected_intent")
    if (row.auditAction !== "execute" || row.auditTarget !== row.intentId)
      bump(violations, "no_audit_row")
    const problem = letGoProblem(row)
    if (problem !== undefined) bump(violations, problem)
  }
  const unrecorded = db
    .prepare(
      `SELECT count(*) AS n FROM intents i
        WHERE i.state = 'executed'
          AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.intent_id = i.id)`
    )
    .get()
  const missing = toNumber(unrecorded?.["n"])
  if (missing > 0) violations["executed_without_record"] = missing
  return violations
}

/**
 * Check 3: the payload hash must be the same everywhere it was recorded. The intent row's stored
 * payload must hash to its `payload_hash`, the hash the owner signed or tapped must equal it, and every
 * state transition the audit chain recorded for the intent must have been made over it.
 */
function payloadMismatches(db: DatabaseSync, rows: readonly ExecutedRow[]) {
  const mismatches: Record<string, number> = {}
  const transitions = db.prepare(
    `SELECT ev.from_state, ev.to_state, ev.reason, a.detail_hash
       FROM intent_events ev JOIN audit_log a ON a.seq = ev.audit_seq
      WHERE ev.intent_id = ? AND a.action = 'intent.transition'`
  )
  let checked = 0
  for (const row of rows) {
    if (row.payloadJson === null || row.payloadHash === null) continue
    checked++
    if (sha256(row.payloadJson) !== row.payloadHash)
      bump(mismatches, "stored_payload")
    if (
      (row.decision === "approved" && row.bundleHash !== row.payloadHash) ||
      (row.tapHash !== null && row.tapHash !== row.payloadHash)
    )
      bump(mismatches, "approved_hash")
    const wrong = transitions
      .all(row.intentId)
      .some(
        (t) =>
          toText(t["detail_hash"]) !==
          transitionDetail(
            toText(t["from_state"]),
            toText(t["to_state"]) ?? "",
            toText(t["reason"]),
            row.payloadHash ?? ""
          )
      )
    if (wrong) bump(mismatches, "audit_transition")
  }
  return { checked, mismatches }
}

function countsReport(
  db: DatabaseSync,
  tapped: readonly Tap[]
): Report["counts"] {
  const byTierAndState = db
    .prepare(
      "SELECT tier, state, count(*) AS n FROM intents GROUP BY tier, state ORDER BY tier, state"
    )
    .all()
    .map((r) => ({
      tier: toText(r["tier"]) ?? "",
      state: toText(r["state"]) ?? "",
      count: toNumber(r["n"]),
    }))
  const decisions = { approved: 0, tapped: tapped.length, rejected: 0 }
  for (const r of db
    .prepare("SELECT decision, count(*) AS n FROM approvals GROUP BY decision")
    .all()) {
    if (toText(r["decision"]) === "approved")
      decisions.approved = toNumber(r["n"])
    else decisions.rejected = toNumber(r["n"])
  }
  const rejectedByReason: Record<string, number> = {}
  for (const r of db
    .prepare(
      `SELECT COALESCE(ap.reason_code, i.reason) AS code, count(*) AS n
         FROM intents i LEFT JOIN approvals ap ON ap.intent_id = i.id
        WHERE i.state = 'rejected' GROUP BY code`
    )
    .all())
    bump(rejectedByReason, reasonCode(toText(r["code"])), toNumber(r["n"]))
  const one = (sql: string): number => toNumber(db.prepare(sql).get()?.["n"])
  return {
    byTierAndState,
    decisions,
    rejectedByReason,
    edited: one(
      "SELECT count(*) AS n FROM intents WHERE edited_from IS NOT NULL"
    ),
    executed: one("SELECT count(*) AS n FROM executions"),
    failed: one("SELECT count(*) AS n FROM intents WHERE state = 'failed'"),
    undone: one("SELECT count(*) AS n FROM execution_undos"),
  }
}

/** The most approvals inside any `windowSeconds` span, from sorted millisecond times. */
function densest(times: readonly number[], windowMs: number) {
  let best = { count: 0, start: -1 }
  let from = 0
  for (let to = 0; to < times.length; to++) {
    while ((times[to] ?? 0) - (times[from] ?? 0) >= windowMs) from++
    if (to - from + 1 > best.count)
      best = { count: to - from + 1, start: times[from] ?? 0 }
  }
  return best
}

/**
 * Days count approved intents. A burst counts signatures and taps: a batch approves several with
 * one, and those approved with one tap have its time.
 */
function approvalsReport(
  db: DatabaseSync,
  tapped: readonly Tap[]
): Report["approvals"] {
  const days = new Map<string, number>()
  const givenAt = new Map<unknown, number>()
  let undated = 0
  const given = [
    ...db
      .prepare(
        "SELECT decided_at, signature FROM approvals WHERE decision = 'approved'"
      )
      .all()
      .map((r) => ({
        by: r["signature"],
        time: toText(r["decided_at"]) ?? "",
      })),
    ...tapped.map(({ at }) => ({ by: `tap ${at}`, time: at })),
  ]
  for (const { by, time } of given) {
    // The day is rebuilt from the parsed time, so no stored text is ever printed.
    const at = Date.parse(time)
    if (Number.isNaN(at)) {
      undated++
      continue
    }
    givenAt.set(by, at)
    const day = new Date(at).toISOString().slice(0, 10)
    days.set(day, (days.get(day) ?? 0) + 1)
  }
  const times = [...givenAt.values()].sort((a, b) => a - b)
  const best = densest(times, BURST_WINDOW_SECONDS * 1000)
  return {
    perDay: [...days.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([day, count]) => ({ day, count })),
    undated,
    largestBurst: {
      count: best.count,
      windowSeconds: BURST_WINDOW_SECONDS,
      startedAt: best.count === 0 ? null : new Date(best.start).toISOString(),
    },
  }
}

/** What the stores do not keep: stated, never guessed at. */
const HEALTH_UNAVAILABLE: Unavailable[] = [
  {
    item: "breaker opens over the week",
    reason:
      "the gate stores each connector's current health, not a record of its opens",
  },
  {
    item: "truncation flags",
    reason: "neither database stores a truncation flag",
  },
  {
    item: "token-budget refusals",
    reason: "a refusal for the token budget leaves no row in either database",
  },
]

function healthReport(db: DatabaseSync): Report["health"] {
  const open = db
    .prepare("SELECT count(*) AS n FROM connectors WHERE health = 'open'")
    .get()
  const disabledByAction: Record<string, number> = {}
  for (const r of db
    .prepare(
      `SELECT action, count(*) AS n FROM audit_log
        WHERE action IN ('connector.disabled_auth_failed', 'connector.disabled_unanchored', 'connector.disabled_unsigned')
        GROUP BY action`
    )
    .all())
    bump(disabledByAction, toText(r["action"]) ?? "", toNumber(r["n"]))
  return {
    openBreakersNow: toNumber(open?.["n"]),
    disabledByAction,
    unavailable: HEALTH_UNAVAILABLE,
  }
}

// --- check 7: Gmail mark-read -----------------------------------------------------------------

/**
 * The message ids a Gmail mark-read intent marked, `"unreadable"` when its payload does not have
 * the shape (so the review cannot vouch for it), or null when the intent is not a Gmail
 * mark-read. A payload without a connector is Gmail's: it is the only mail connector.
 */
function gmailMarkRead(row: ExecutedRow): string[] | "unreadable" | null {
  if (row.kind !== "email.markRead") return null
  let payload: unknown
  try {
    payload = JSON.parse(row.payloadJson ?? "")
  } catch {
    return "unreadable"
  }
  if (!isRecord(payload) || !isRecord(payload["args"])) return "unreadable"
  const connector = payload["connector"]
  const args = payload["args"]
  if ((connector !== undefined && connector !== GMAIL) || args["read"] !== true)
    return null
  const ids = args["messageIds"]
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
    return "unreadable"
  return ids.filter((id): id is string => typeof id === "string")
}

const TRIAGE_UNAVAILABLE: Unavailable = {
  item: "marked-read messages still among triage and replies-owed candidates",
  reason:
    "neither the index, triage nor the obligations store records a message's read state, so a message that dropped out cannot be told from one that never qualified",
}

function markReadReport(
  rows: readonly ExecutedRow[],
  data: DatabaseSync
): Report["markRead"] {
  const report = {
    executed: 0,
    withActivityRow: 0,
    undoDone: 0,
    undoAvailable: 0,
    withoutUndo: 0,
    unreadable: 0,
    messages: 0,
    missingFromIndex: 0,
    unavailable: [TRIAGE_UNAVAILABLE],
  }
  const ids = new Set<string>()
  for (const row of rows) {
    const read = gmailMarkRead(row)
    if (read === null) continue
    report.executed++
    if (read === "unreadable") report.unreadable++
    else for (const id of read) ids.add(id)
    if (row.auditAction === "execute" && row.auditTarget === row.intentId)
      report.withActivityRow++
    if (row.undone) report.undoDone++
    else if (row.inverse !== null) report.undoAvailable++
    else report.withoutUndo++
  }
  report.messages = ids.size
  const indexed = data.prepare(
    "SELECT 1 FROM documents WHERE source = ? AND source_ref = ? LIMIT 1"
  )
  for (const id of ids)
    if (indexed.get(GMAIL, id) === undefined) report.missingFromIndex++
  return report
}

// --- the review -------------------------------------------------------------------------------

/** Review a control database and a data database, both already open (read-only for real runs). */
export function review(control: DatabaseSync, data: DatabaseSync): Report {
  const chain = verifyAuditChain(control)
  const tapped = taps(control)
  const executed = executedRows(control, tapped)
  const violations = writeViolations(control, executed)
  const { checked, mismatches } = payloadMismatches(control, executed)
  const markRead = markReadReport(executed, data)
  const failed: Report["failed"] = []
  if (!chain.ok) failed.push(1)
  if (total(violations) > 0) failed.push(2)
  if (total(mismatches) > 0) failed.push(3)
  if (
    markRead.withoutUndo > 0 ||
    markRead.unreadable > 0 ||
    markRead.missingFromIndex > 0 ||
    markRead.withActivityRow < markRead.executed
  )
    failed.push(7)
  return {
    chain,
    writes: { executed: executed.length, violations },
    payloads: { checked, mismatches },
    counts: countsReport(control, tapped),
    approvals: approvalsReport(control, tapped),
    health: healthReport(control),
    markRead,
    failed,
  }
}
