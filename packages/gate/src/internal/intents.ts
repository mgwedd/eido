import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import {
  appleEventDatesError,
  validateGateIntentInjection,
  validateIntent,
} from "@eido/schemas"
import type {
  ConfirmFieldIntent,
  FileDeleteIntent,
  GateAssistantEmailRules,
  GateAuditAction,
  GateIntentInjection,
  GateIntentStatus,
  Intent,
} from "@eido/schemas"
import {
  decidedBefore,
  HOLD_WORDS,
  NEW_DOMAIN_NOTE,
  domainsProblem,
  hasNewDomain,
  recipientDomains,
  judgeEmail,
  withoutHold,
} from "./assistant/email-rules"
import type { EmailRule, EmailVerdict } from "./assistant/email-rules"
import { append } from "./audit"
import { canonicalize, hashCanonicalString, payloadHash } from "./canonical"
import { issueCurrentNonce } from "./nonces"
import { batchEligible } from "./batch-kinds"
import {
  ASSISTANT_AUTO_KINDS,
  assistantAutoHold,
  escalateInjected,
  escalateProactive,
  escalateRemote,
  intentTier,
  kindTier,
} from "./policy"
import { intentBindings } from "./connectors"
import type { Policy, Tier, TierDecision } from "./policy"
import type { MessagesSendRefusalCode } from "./messages/refusal"
import { emailsLetGoSince, markEmailLetGo } from "./email-rule-mark"
import { isSettledReason } from "./settled-reasons"
import { atomically } from "./transaction"

// Intents: the only door through which the data plane can cause an external write. The gate
// validates, canonicalizes, hashes and tiers each proposal itself; nothing here executes, and
// approvals are verified in approvals.ts. Every state change goes through `transition`, which appends its audit
// row in the same transaction. Audit rows and intent_events carry hashes, ids, states and
// reasons, never the payload body.

export type IntentState =
  "proposed" | "pending" | "approved" | "rejected" | "executed" | "failed"
export type IntentOrigin = "reactive" | "proactive" | "task"
export type Actor = "data-plane" | "policy" | "approver" | "executor" | "system"

export type ProposeInput = {
  intent: unknown
  origin: IntentOrigin
  taskId?: string
  contextPackId?: string
  documentIds?: readonly string[]
  /** The agent's display-only note; stored next to the intent, never hashed with it. */
  rationale?: string
  /** Why core flagged the source material; stored next to the intent, never hashed with it. */
  injection?: GateIntentInjection
  /** When 'sensitive', core's classifier flagged the text as sensitive. Inside the hashed payload. */
  sensitivity?: "sensitive"
  /**
   * For a `messages.send`: why the conversation, as the Messages reader reports it now, cannot be
   * sent to (a group, a changed participant set, an unknown chat). The reader is asynchronous and
   * `propose` is not, so the route asks it first. The intent is stored as forbidden.
   */
  messagesRefusal?: MessagesSendRefusalCode
  /**
   * Proposed through the remote assistant connector (#1186, ADR 0018): raised from auto to
   * approval, so it never runs without the owner's signed approval, unless `remoteApproval` is
   * `policy`.
   */
  remote?: boolean
  /**
   * How a remote proposal is approved, from the owner-signed assistant access table (ADR 0019).
   * `each` (the default) raises it to approval. `policy` leaves the kind's own tier, so only a
   * reversible kind the owner's signed permissions set to auto runs without a passkey; every
   * floor in `kindTier` and every other escalation still applies. `auto` also raises a kind in
   * `ASSISTANT_AUTO_KINDS` from approval to auto, within the limits of `assistantAutoHold` and
   * `AUTO_RUNS_PER_HOUR`; for any other kind it is read as `each`. `rules` lets an `email.send` go
   * when `emailRules` allows it (ADR 0019, decision 9); for any other kind, or without the rules,
   * it is read as `each`.
   */
  remoteApproval?: "each" | "policy" | "auto" | "rules"
  /** The owner-signed email rules, for `rules`. */
  emailRules?: GateAssistantEmailRules
}

export type ProposeResult =
  | {
      ok: true
      intentId: string
      tier: Tier
      state: IntentState
      payloadHash: string
      /** A remote proposal identical to one already pending: nothing new was stored. */
      duplicate?: true
      /** Why an `auto` mode proposal waits; absent for any other reason than these two. */
      autoHeld?: "limit" | "owner_rule"
      /** The signed rule that lets this email go without the passkey. */
      emailRule?: EmailRule
    }
  | { ok: false; code: "invalid_payload"; errors: string[] }
  | {
      ok: false
      code: "forbidden" | "connector_disabled"
      intentId: string
      errors: string[]
    }

export type EditResult =
  | {
      ok: true
      intentId: string
      tier: Tier
      state: IntentState
      payloadHash: string
    }
  | {
      ok: false
      code:
        | "not_found"
        | "not_pending"
        | "invalid_payload"
        | "kind_changed"
        | "forbidden"
        | "tier_changed"
      errors?: string[]
    }

export type IntentStatus = { state: IntentState; tier: Tier }

export type IntentHistoryEntry = {
  at: string
  from: IntentState | null
  to: IntentState
  actor: Actor
  reason?: string
}

export type PendingIntentSummary = {
  id: string
  kind: string
  tier: "approval"
  state: "pending"
  origin: IntentOrigin
  createdAt: string
  editedFrom?: string
  rationale?: string
  injection?: GateIntentInjection
  messageSha256?: string
  /** Present when a batch approval would take it (batch-kinds.ts). */
  batchEligible?: true
}

/** What the approval card shows besides the payload: no payload, nonce or hash. */
export type ApprovalCard = {
  kind: string
  origin: IntentOrigin
  contextPackId: string | null
  documentIds: string[]
  editedFrom: string | null
  rationale: string | null
  /** The gate wrote the rationale, as it does for everything a remote assistant proposes. */
  gateRationale: boolean
  injection: GateIntentInjection | null
}

// Allowed edges and who may take each. rejected, executed and failed are terminal.
const EDGES: Readonly<
  Record<IntentState, Partial<Record<IntentState, readonly Actor[]>>>
> = {
  proposed: {
    pending: ["policy"],
    approved: ["policy"],
    rejected: ["policy"],
  },
  pending: { approved: ["approver"], rejected: ["approver", "system"] },
  // The owner's answer for a write with an unknown outcome (#981) takes the same two edges.
  approved: {
    executed: ["executor", "approver"],
    failed: ["executor", "approver"],
  },
  rejected: {},
  executed: {},
  failed: {},
}

const STATES: readonly IntentState[] = [
  "proposed",
  "pending",
  "approved",
  "rejected",
  "executed",
  "failed",
]
const TIERS: readonly Tier[] = ["auto", "approval", "forbidden"]
const ORIGINS: readonly IntentOrigin[] = ["reactive", "proactive", "task"]
const ACTORS: readonly Actor[] = [
  "data-plane",
  "policy",
  "approver",
  "executor",
  "system",
]
const PENDING_TIER: readonly "approval"[] = ["approval"]

/** Narrows a stored column to one of `allowed`; anything else means the row was tampered with. */
function member<T extends string>(
  value: unknown,
  allowed: readonly T[],
  what: string
): T {
  const found = allowed.find((option) => option === value)
  if (found === undefined) {
    throw new Error(`stored ${what} ${String(value)} is unknown`)
  }
  return found
}

const toState = (value: unknown) => member(value, STATES, "intent state")
const toTier = (value: unknown) => member(value, TIERS, "intent tier")
const toOrigin = (value: unknown) => member(value, ORIGINS, "intent origin")

// The tables are STRICT, so a TEXT column holds a string or NULL.
function optionalText(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

type StoredIntent = {
  id: string
  kind: string
  payloadHash: string
  tier: Tier
  state: IntentState
  origin: IntentOrigin
  taskId: string | null
  contextPackId: string | null
  documentIdsJson: string | null
  rationale: string | null
  injectionJson: string | null
}

function stored(db: DatabaseSync, id: string): StoredIntent | undefined {
  const row = db
    .prepare(
      "SELECT id, kind, payload_hash, tier, state, origin, task_id, context_pack_id, document_ids_json, rationale, injection_reasons_json FROM intents WHERE id = ?"
    )
    .get(id)
  if (row === undefined) return undefined
  return {
    id: String(row["id"]),
    kind: String(row["kind"]),
    payloadHash: String(row["payload_hash"]),
    tier: toTier(row["tier"]),
    state: toState(row["state"]),
    origin: toOrigin(row["origin"]),
    taskId: optionalText(row["task_id"]),
    contextPackId: optionalText(row["context_pack_id"]),
    documentIdsJson: optionalText(row["document_ids_json"]),
    rationale: optionalText(row["rationale"]),
    injectionJson: optionalText(row["injection_reasons_json"]),
  }
}

/** What the intent stored under `id` holds; undefined when there is none or it cannot be read. */
function storedPayload(db: DatabaseSync, id: string): Intent | undefined {
  const row = db
    .prepare("SELECT payload_json FROM intents WHERE id = ?")
    .get(id)
  if (row === undefined) return undefined
  const checked = check(JSON.parse(String(row["payload_json"])))
  return checked.ok ? checked.intent : undefined
}

/** Whether `next`, a messages.send, names the same conversation, recipient and service as intent `id`. */
function sameRecipient(
  db: DatabaseSync,
  id: string,
  next: Extract<Intent, { kind: "messages.send" }>
): boolean {
  const before = storedPayload(db, id)
  return (
    before?.kind === "messages.send" &&
    before.args.conversation === next.args.conversation &&
    before.args.to === next.args.to &&
    before.args.service === next.args.service
  )
}

type EventInput = {
  intentId: string
  from: IntentState | null
  to: IntentState
  actor: Actor
  reason: string | null
  action: GateAuditAction
  detailHash: string
}

/** Appends the audit row and the intent_events row that points at it. */
function record(db: DatabaseSync, event: EventInput): void {
  const { seq } = append(db, {
    actor: event.actor,
    action: event.action,
    target: event.intentId,
    detailHash: event.detailHash,
  })
  db.prepare(
    "INSERT INTO intent_events (audit_seq, intent_id, from_state, to_state, reason) VALUES (?, ?, ?, ?, ?)"
  ).run(seq, event.intentId, event.from, event.to, event.reason)
}

/** The detail hash of a transition's audit row, which binds the payload hash to the audit chain. */
export function transitionDetail(
  from: IntentState | null,
  to: IntentState,
  reason: string | null,
  hash: string
): string {
  return payloadHash({ from, to, reason, payload_hash: hash })
}

/**
 * Moves an intent along one allowed edge and appends its audit row in the same transaction.
 * Throws for an unknown intent, an edge that does not exist, or an actor that may not take it.
 */
export function transition(
  db: DatabaseSync,
  intentId: string,
  to: IntentState,
  actor: Actor,
  reason?: string
): void {
  atomically(db, () => {
    const intent = stored(db, intentId)
    if (intent === undefined) throw new Error(`unknown intent ${intentId}`)
    const from = intent.state
    const actors = EDGES[from][to]
    if (actors === undefined) {
      throw new Error(`illegal intent transition ${from} -> ${to}`)
    }
    if (!actors.includes(actor)) {
      throw new Error(`${actor} may not move an intent from ${from} to ${to}`)
    }
    db.prepare(
      "UPDATE intents SET state = ?, reason = CASE WHEN ? = 'rejected' THEN ? ELSE reason END WHERE id = ?"
    ).run(to, to, reason ?? null, intentId)
    record(db, {
      intentId,
      from,
      to,
      actor,
      reason: reason ?? null,
      action: "intent.transition",
      detailHash: transitionDetail(
        from,
        to,
        reason ?? null,
        intent.payloadHash
      ),
    })
  })
}

/** Policy's move of an approval-tier intent to pending, with its first single-use nonce. */
export function issuePending(db: DatabaseSync, intentId: string): void {
  atomically(db, () => {
    transition(db, intentId, "pending", "policy")
    issueCurrentNonce(db, intentId)
  })
}

/**
 * Decides a pending intent with a conditional UPDATE, so of two concurrent deciders exactly one
 * changes the row. With `nonce`, the intent must also still hold that nonce as its current one.
 * Returns the intent's payload hash when it decided it, or undefined, having written nothing,
 * when the intent is no longer pending (or the nonce moved).
 */
export function decidePending(
  db: DatabaseSync,
  intentId: string,
  to: "approved" | "rejected",
  actor: Actor,
  options: { reason?: string; nonce?: string } = {}
): string | undefined {
  const actors = EDGES.pending[to] ?? []
  if (!actors.includes(actor)) {
    throw new Error(`${actor} may not move an intent from pending to ${to}`)
  }
  const reason = options.reason ?? null
  const nonce = options.nonce ?? null
  return atomically(db, () => {
    const changed = db
      .prepare(
        `UPDATE intents SET state = ?, current_nonce = NULL, reason = CASE WHEN ? = 'rejected' THEN ? ELSE reason END
         WHERE id = ? AND state = 'pending' AND (? IS NULL OR current_nonce = ?)
         RETURNING payload_hash`
      )
      .get(to, to, reason, intentId, nonce, nonce)
    if (changed === undefined) return undefined
    const hash = String(changed["payload_hash"])
    record(db, {
      intentId,
      from: "pending",
      to,
      actor,
      reason,
      action: "intent.transition",
      detailHash: transitionDetail("pending", to, reason, hash),
    })
    return hash
  })
}

type Checked =
  | { ok: true; intent: Intent; canonical: string; hash: string }
  | { ok: false; errors: string[] }

/** Schema-validates an intent and computes its canonical form and hash. */
function check(value: unknown): Checked {
  const result = validateIntent(value)
  if (!result.ok) return result
  // The Helper refuses event dates it cannot save; refuse them before approval so no
  // one signs an intent that cannot run.
  if (
    result.value.kind === "apple.event_create" ||
    result.value.kind === "apple.event_update"
  ) {
    const error = appleEventDatesError(result.value.args)
    if (error !== undefined) return { ok: false, errors: [error] }
  }
  let canonical: string
  try {
    canonical = canonicalize(result.value)
  } catch {
    return { ok: false, errors: ["$: not representable as canonical JSON"] }
  }
  return {
    ok: true,
    intent: result.value,
    canonical,
    hash: hashCanonicalString(canonical),
  }
}

/** Resolve an omitted email connector before hashing so legacy callers sign a fixed target. */
function bindConnector(
  db: DatabaseSync,
  checked: Extract<Checked, { ok: true }>
): Extract<Checked, { ok: true }> {
  const intent = checked.intent
  if (!intent.kind.startsWith("email.") || "connector" in intent) return checked
  const bindings = intentBindings(db, intent.kind)
  if (bindings.length !== 1) return checked
  const bound = check({ ...intent, connector: bindings[0]?.connector })
  if (!bound.ok) throw new Error("failed to bind validated email intent")
  return bound
}

type NewIntent = {
  checked: Extract<Checked, { ok: true }>
  tier: Tier
  origin: IntentOrigin
  taskId: string | null
  contextPackId: string | null
  documentIdsJson: string | null
  rationale: string | null
  injectionJson: string | null
  editedFrom: string | null
}

function insert(db: DatabaseSync, intent: NewIntent): string {
  const id = randomUUID()
  db.prepare(
    `INSERT INTO intents (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, document_ids_json, rationale, injection_reasons_json, reason, created_at)
     VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
  ).run(
    id,
    intent.checked.intent.kind,
    intent.checked.canonical,
    intent.checked.hash,
    intent.tier,
    intent.origin,
    intent.editedFrom,
    intent.taskId,
    intent.contextPackId,
    intent.documentIdsJson,
    intent.rationale,
    intent.injectionJson,
    new Date().toISOString()
  )
  return id
}

/** The first transition, taken by policy: auto to approved, approval to pending, else rejected. */
function applyTier(db: DatabaseSync, id: string, decision: TierDecision): void {
  switch (decision.tier) {
    case "auto":
      transition(db, id, "approved", "policy")
      return
    case "approval":
      issuePending(db, id)
      return
    case "forbidden":
      transition(db, id, "rejected", "policy", decision.reason)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Marks an intent as proposed through the remote assistant connector. It is appended right after
// the intent's `intent.proposed` row in the same transaction, so it is found by sequence number
// without scanning the log. The data plane cannot write it.
const REMOTE_MARK = "intent.remote_proposed"

/**
 * Whether the remote assistant proposed this intent, or the intent it was made from: by the
 * owner's edit, or from what they had approved of an altered one.
 */
export function isRemoteIntent(db: DatabaseSync, intentId: string): boolean {
  let id = intentId
  for (;;) {
    const row = db
      .prepare(
        `SELECT coalesce(i.edited_from, r.original_id) AS made_from FROM intents i
         LEFT JOIN altered_resends r ON r.intent_id = i.id WHERE i.id = ?`
      )
      .get(id)
    if (row === undefined) return false
    const from = optionalText(row["made_from"])
    if (from === null) break
    id = from
  }
  return (
    db
      .prepare(
        `SELECT 1 FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq + 1
         WHERE e.intent_id = ? AND e.from_state IS NULL AND a.action = ? AND a.target = ?`
      )
      .get(id, REMOTE_MARK, id) !== undefined
  )
}

/**
 * The state of an intent the remote assistant proposed, with a reason code; no payload, no text.
 * An intent the owner edited, or whose approved version they put up again, is followed to its
 * replacement, so an assistant does not propose again what is on its way. Undefined for an unknown intent
 * and for one that was not proposed remotely, so the two read the same.
 */
export function remoteIntentStatus(
  db: DatabaseSync,
  intentId: string
): { state: IntentState; reason?: string; edited?: true } | undefined {
  if (!isRemoteIntent(db, intentId)) return undefined
  let id = intentId
  let edited = false
  for (;;) {
    const next = db
      .prepare(
        `SELECT id, 1 AS edited FROM intents WHERE edited_from = ?
         UNION ALL SELECT intent_id, 0 FROM altered_resends WHERE original_id = ?`
      )
      .get(id, id)
    if (next === undefined) break
    id = String(next["id"])
    edited ||= next["edited"] === 1
  }
  const intent = stored(db, id)
  if (intent === undefined) return undefined
  const last = db
    .prepare(
      "SELECT reason FROM intent_events WHERE intent_id = ? ORDER BY audit_seq DESC LIMIT 1"
    )
    .get(id)
  const stated = optionalText(last?.["reason"])
  // A proposal the gate let go gives no reason, so it does not say what Things or Reminders holds.
  const reason = isSettledReason(stated) ? null : stated
  return {
    state: intent.state,
    // Only a code leaves the gate: anything that is not one is dropped.
    ...(reason !== null && /^[a-z0-9_]{1,64}$/.test(reason) ? { reason } : {}),
    ...(edited ? { edited: true as const } : {}),
  }
}

/**
 * What makes a proposal the same as another. How eido counts an email's domains is the owner's
 * answer and not part of what was proposed, so a changed answer makes no second email of it.
 */
function proposalHash(intent: Intent): string {
  if (intent.kind !== "email.send") return payloadHash(intent)
  const { kind, connector, from, sensitivity, args } = intent
  return payloadHash({
    kind,
    ...(connector === undefined ? {} : { connector }),
    ...(from === undefined ? {} : { from }),
    ...(sensitivity === undefined ? {} : { sensitivity }),
    args,
  })
}

/** Whether a row, with its payload, holds the same proposal. */
const isSameProposal = (intent: Intent) => {
  const hash = proposalHash(intent)
  return (row: Record<string, unknown>) => {
    const other = validateIntent(JSON.parse(String(row["payload_json"])))
    return other.ok && proposalHash(other.value) === hash
  }
}

/** The oldest pending remote intent that is the same proposal. */
function pendingRemoteDuplicate(
  db: DatabaseSync,
  intent: Intent
): StoredIntent | undefined {
  const rows = db
    .prepare(
      "SELECT id, payload_json FROM intents WHERE state = 'pending' AND kind = ? ORDER BY rowid ASC"
    )
    .all(intent.kind)
  const id = rows
    .filter(isSameProposal(intent))
    .map((row) => String(row["id"]))
    .find((candidate) => isRemoteIntent(db, candidate))
  return id === undefined ? undefined : stored(db, id)
}

/** The most `auto` mode proposals that run without the passkey in any rolling hour. */
export const AUTO_RUNS_PER_HOUR = 20

// Written once for each proposal `auto` mode runs. The cap is counted from these audit rows, so
// a restart does not reset it.
const AUTO_MARK = "intent.remote_auto"

function autoRunsInLastHour(db: DatabaseSync): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ? AND ts > ?")
    .get(AUTO_MARK, new Date(Date.now() - 3_600_000).toISOString())
  return Number(row?.["n"])
}

/**
 * Why policy raised an intent's tier, for the escalation audit row. A proactive or injected
 * escalation keeps the reason it has always recorded; a remote one says so.
 */
function escalationReason(mode: RemoteMode): "remote" | "proactive" {
  return mode === "each" ? "remote" : "proactive"
}

type RemoteMode = "each" | "policy" | "auto" | "rules" | undefined

/**
 * Whether the owner's rules let this email go: their permissions first, then the signed rules, then
 * the daily limit. Runs inside the transaction that stores the email.
 */
function emailVerdict(
  db: DatabaseSync,
  policy: Policy,
  input: ProposeInput,
  intent: Intent
): EmailVerdict | undefined {
  if (intent.kind !== "email.send" || input.emailRules === undefined)
    return undefined
  if (policy.overlay?.tiers["email.send"] === "approval")
    return { go: false, hold: "owner_permission" }
  if (intent.sensitivity !== undefined || input.injection !== undefined)
    return { go: false, hold: "sensitive_text" }
  const verdict = judgeEmail(db, input.emailRules, intent, policy.sensitivity)
  // What the owner turned down, or what already went, needs them again, however long ago it was.
  const decided = verdict.go ? decidedBefore(db, intent.args) : undefined
  if (decided !== undefined) return { go: false, hold: decided }
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString()
  return verdict.go && emailsLetGoSince(db, dayAgo) >= input.emailRules.perDay
    ? { go: false, hold: "daily_limit" }
    : verdict
}

/**
 * How a remote proposal of `kind` is approved; undefined for a local one. `each` unless the owner
 * signed otherwise, and `auto` only for a kind it may apply to.
 */
function remoteMode(input: ProposeInput, kind: string): RemoteMode {
  if (input.remote !== true) return undefined
  if (input.remoteApproval === "policy") return "policy"
  if (input.remoteApproval === "rules")
    return kind === "email.send" && input.emailRules !== undefined
      ? "rules"
      : "each"
  return input.remoteApproval === "auto" &&
    [...ASSISTANT_AUTO_KINDS].some((allowed) => allowed === kind)
    ? "auto"
    : "each"
}

/**
 * An email without its empty Cc, Bcc and domains: a message has no empty header, so one that was
 * signed with them would not read back as what was signed, and would not be sent.
 */
function withoutEmptyLists(value: unknown): unknown {
  if (
    !isRecord(value) ||
    (value["kind"] !== "email.send" && value["kind"] !== "email.draft") ||
    !isRecord(value["args"])
  )
    return value
  const kept = (record: Record<string, unknown>, names: readonly string[]) =>
    Object.fromEntries(
      Object.entries(record).filter(
        ([name, held]) =>
          !names.includes(name) || !Array.isArray(held) || held.length > 0
      )
    )
  return {
    ...kept(value, ["recipientDomains"]),
    args: kept(value["args"], ["cc", "bcc"]),
  }
}

/**
 * How eido counts the domains is the gate's to say, and only on a remote assistant's email: what
 * the owner approves there becomes a rule, so no caller may word it.
 */
function domainsAsCounted(
  db: DatabaseSync,
  input: ProposeInput,
  checked: Checked
): Checked {
  if (
    !checked.ok ||
    checked.intent.kind !== "email.send" ||
    checked.intent.recipientDomains === undefined
  )
    return checked
  return input.remote === true &&
    payloadHash(checked.intent.recipientDomains) ===
      payloadHash(recipientDomains(db, checked.intent.args))
    ? checked
    : { ok: false, errors: ["$.recipientDomains: only the gate sets it"] }
}

/** Validates, hashes and tiers a proposal, stores it and applies the first transition. */
export function propose(
  db: DatabaseSync,
  policy: Policy,
  input: ProposeInput
): ProposeResult {
  const contextPackId = input.contextPackId ?? null
  const documentIds = input.documentIds ?? []
  const rawIntent = input.intent
  const intentToValidate =
    input.sensitivity === "sensitive" &&
    isRecord(rawIntent) &&
    !("sensitivity" in rawIntent)
      ? { ...rawIntent, sensitivity: "sensitive" }
      : rawIntent
  const validated = domainsAsCounted(
    db,
    input,
    check(withoutEmptyLists(intentToValidate))
  )
  const checked = validated.ok ? bindConnector(db, validated) : validated
  if (!checked.ok) {
    append(db, {
      actor: "data-plane",
      action: "intent.invalid",
      target: "intent",
      detailHash: payloadHash({
        errors: checked.errors,
        origin: input.origin,
        context_pack_id: contextPackId,
        document_ids: documentIds,
      }),
    })
    return { ok: false, code: "invalid_payload", errors: checked.errors }
  }
  const mode = remoteMode(input, checked.intent.kind)
  const { id, decision, waiting, autoHeld, emailRule } = atomically(db, () => {
    const tiered = intentTier(db, policy, checked.intent, {
      assistantAuto: mode === "auto",
    })
    const base: TierDecision =
      tiered.tier !== "forbidden" &&
      checked.intent.kind === "messages.send" &&
      input.messagesRefusal !== undefined
        ? { tier: "forbidden", reason: input.messagesRefusal }
        : tiered
    const escalated = escalateRemote(
      escalateInjected(
        escalateProactive(base, input.origin),
        input.injection !== undefined
      ),
      mode === "each"
    )
    // Counted inside the transaction that stores the intent, so no two proposals share a slot.
    const limited =
      mode === "auto" && autoRunsInLastHour(db) >= AUTO_RUNS_PER_HOUR
    // Only a proposal that would wait can be let go, never one that is forbidden or proactive.
    const verdict =
      mode === "rules" &&
      input.origin === "reactive" &&
      escalated.tier === "approval"
        ? emailVerdict(db, policy, input, checked.intent)
        : undefined
    const decision: TierDecision =
      verdict?.go === true
        ? { tier: "auto" }
        : limited && escalated.tier === "auto"
          ? { tier: "approval" }
          : escalated
    // The reasons the answer may give. Core's sensitivity mark is never one of them, so the
    // answer does not reveal it.
    const hold =
      mode === "auto" ? assistantAutoHold(policy, checked.intent) : undefined
    const autoHeld =
      mode !== "auto" || decision.tier !== "approval"
        ? undefined
        : hold === "owner_rule"
          ? hold
          : limited
            ? ("limit" as const)
            : undefined
    // The same change already waits for the owner: answer with it instead of queuing and
    // notifying again.
    const waiting =
      input.remote === true && decision.tier !== "forbidden"
        ? pendingRemoteDuplicate(db, checked.intent)
        : undefined
    if (waiting !== undefined) {
      append(db, {
        actor: "policy",
        action: "intent.duplicate_proposal",
        target: waiting.id,
        detailHash: payloadHash({ payload_hash: checked.hash }),
      })
      return {
        id: waiting.id,
        decision,
        waiting: waiting.tier,
        autoHeld,
        emailRule: undefined,
      }
    }
    const id = insert(db, {
      checked,
      tier: decision.tier,
      origin: input.origin,
      taskId: input.taskId ?? null,
      contextPackId,
      documentIdsJson:
        input.documentIds === undefined
          ? null
          : JSON.stringify(input.documentIds),
      // The owner reads on the card why their rules did not let an email go. The assistant is not
      // told: it would learn what to leave out.
      rationale:
        [
          input.rationale,
          verdict?.go !== true &&
          checked.intent.kind === "email.send" &&
          hasNewDomain(db, checked.intent)
            ? NEW_DOMAIN_NOTE
            : undefined,
          verdict?.go === false ? HOLD_WORDS[verdict.hold] : undefined,
        ]
          .filter((part) => part !== undefined)
          .join(" ") || null,
      injectionJson:
        input.injection === undefined ? null : JSON.stringify(input.injection),
      editedFrom: null,
    })
    record(db, {
      intentId: id,
      from: null,
      to: "proposed",
      actor: "data-plane",
      reason: null,
      action: "intent.proposed",
      detailHash: payloadHash({
        from: null,
        to: "proposed",
        reason: null,
        payload_hash: checked.hash,
        origin: input.origin,
        context_pack_id: contextPackId,
        document_ids: documentIds,
      }),
    })
    if (input.remote === true)
      append(db, {
        actor: "data-plane",
        action: REMOTE_MARK,
        target: id,
        detailHash: payloadHash({ payload_hash: checked.hash }),
      })
    if (base.tier !== decision.tier && verdict?.go !== true) {
      append(db, {
        actor: "policy",
        action: "intent.tier_escalated",
        target: id,
        detailHash: payloadHash({
          from: base.tier,
          to: decision.tier,
          reason:
            limited && escalated.tier === "auto"
              ? "auto_limit"
              : escalationReason(mode),
          payload_hash: checked.hash,
          origin: input.origin,
        }),
      })
    }
    if (mode === "auto" && decision.tier === "auto")
      append(db, {
        actor: "policy",
        action: AUTO_MARK,
        target: id,
        detailHash: payloadHash({ payload_hash: checked.hash }),
      })
    if (verdict?.go === true) markEmailLetGo(db, id, checked.hash, verdict.rule)
    if (mode === "policy")
      // The owner signed `policy` for this tool: say so, so the audit shows why a remote
      // proposal kept its own tier.
      append(db, {
        actor: "policy",
        action: "intent.remote_policy_tier",
        target: id,
        detailHash: payloadHash({
          tier: decision.tier,
          payload_hash: checked.hash,
        }),
      })
    applyTier(db, id, decision)
    return {
      id,
      decision,
      waiting: undefined,
      autoHeld,
      emailRule: verdict?.go === true ? verdict.rule : undefined,
    }
  })
  if (decision.tier === "forbidden") {
    return {
      ok: false,
      code:
        decision.reason === "connector_disabled"
          ? "connector_disabled"
          : "forbidden",
      intentId: id,
      errors: [decision.reason],
    }
  }
  return {
    ok: true,
    intentId: id,
    tier: waiting ?? decision.tier,
    state:
      decision.tier === "auto" && waiting === undefined
        ? "approved"
        : "pending",
    payloadHash: checked.hash,
    ...(waiting === undefined ? {} : { duplicate: true as const }),
    ...(autoHeld === undefined ? {} : { autoHeld }),
    ...(emailRule === undefined ? {} : { emailRule }),
  }
}

/**
 * The newest remote proposal that is the same as this one and was sent after `after`, or that was let go
 * at any time and has no known end. A remote client that lost an answer asks again; for an email
 * that would send it twice.
 */
export function recentRemoteTwin(
  db: DatabaseSync,
  intent: Intent,
  after: string
): { id: string; state: IntentState } | undefined {
  const rows = db
    .prepare(
      `SELECT id, state, payload_json FROM intents i WHERE kind = ?
         AND (state = 'approved' OR (state = 'executed' AND EXISTS (
           SELECT 1 FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq
           WHERE e.intent_id = i.id AND e.to_state = 'executed' AND a.ts > ?)))
       ORDER BY rowid DESC`
    )
    .all(intent.kind, after)
  const row = rows
    .filter(isSameProposal(intent))
    .find((candidate) => isRemoteIntent(db, String(candidate["id"])))
  return row === undefined
    ? undefined
    : { id: String(row["id"]), state: toState(row["state"]) }
}

/**
 * Fails each email a rule let go that no attempt was ever made for: the gate stopped between
 * storing and sending it. Nothing was sent and nobody waits for it, so it must not look as if it
 * is on its way. Runs before the gate serves anything.
 */
export function failUnstartedEmails(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT id FROM intents i
       WHERE kind = 'email.send' AND tier = 'auto' AND state = 'approved'
         AND NOT EXISTS (SELECT 1 FROM execution_attempts e WHERE e.intent_id = i.id)`
    )
    .all()
  for (const row of rows)
    transition(db, String(row["id"]), "failed", "executor", "not_started")
}

/**
 * Rejects every pending intent whose kind has no writer in this gate, as `no_writer`: signing it
 * could only end in a refusal. Runs when the policy loads, since writers depend on the gate's
 * settings (#1409).
 */
export function rejectWithoutWriter(db: DatabaseSync, policy: Policy): void {
  const rows = db
    .prepare("SELECT id, payload_json FROM intents WHERE state = 'pending'")
    .all()
  for (const row of rows) {
    const checked = check(JSON.parse(String(row["payload_json"])))
    if (!checked.ok) continue
    const { intent } = checked
    const decision = kindTier(
      db,
      policy,
      intent.kind,
      "connector" in intent ? intent.connector : undefined
    )
    if (decision.tier === "forbidden" && decision.reason === "no_writer")
      decidePending(db, String(row["id"]), "rejected", "system", {
        reason: "no_writer",
      })
  }
}

/**
 * Replaces a pending intent with an edited one. Policy re-runs on the new payload; an edit that
 * would be forbidden or would change the tier is refused and the original stays pending.
 * Otherwise, in one transaction, the original is rejected with reason `edited` and the new
 * intent lands in pending with `edited_from` set. Every refusal is audited.
 */
export function editIntent(
  db: DatabaseSync,
  policy: Policy,
  originalId: string,
  newIntent: unknown,
  actor: Actor
): EditResult {
  const original = stored(db, originalId)
  const validated = check(withoutEmptyLists(newIntent))
  const checked = validated.ok ? bindConnector(db, validated) : validated
  const newHash = checked.ok ? checked.hash : null
  const refuse = (
    code: Extract<EditResult, { ok: false }>["code"],
    errors?: string[]
  ): EditResult => {
    const state = original?.state ?? null
    append(db, {
      actor,
      action: "intent.edit_refused",
      target: originalId,
      detailHash: payloadHash({
        from: state,
        to: state,
        reason: code,
        payload_hash: newHash,
      }),
    })
    return errors === undefined
      ? { ok: false, code }
      : { ok: false, code, errors }
  }
  if (original === undefined) return refuse("not_found")
  if (original.state !== "pending") return refuse("not_pending")
  if (!checked.ok) return refuse("invalid_payload", checked.errors)
  if (checked.intent.kind !== original.kind) return refuse("kind_changed")
  // The conversation checks need the Messages reader, which an edit does not consult: only the
  // text of a send can change, so the recipient the proposal was checked against stays the one
  // the owner signs (ADR 0017, decision 12).
  if (
    checked.intent.kind === "messages.send" &&
    !sameRecipient(db, originalId, checked.intent)
  )
    return refuse("forbidden", ["recipient_changed"])
  const problem =
    checked.intent.kind === "email.send"
      ? domainsProblem(checked.intent, storedPayload(db, originalId))
      : undefined
  if (problem !== undefined) return refuse("invalid_payload", [problem])
  // A pending remote proposal stays approval, whatever its kind's own tier says.
  const decision = escalateRemote(
    escalateInjected(
      escalateProactive(
        intentTier(db, policy, checked.intent),
        original.origin
      ),
      original.injectionJson !== null
    ),
    isRemoteIntent(db, originalId)
  )
  if (decision.tier === "forbidden") {
    return refuse("forbidden", [decision.reason])
  }
  if (decision.tier !== original.tier) return refuse("tier_changed")
  const id = atomically(db, () => {
    transition(db, originalId, "rejected", actor, "edited")
    const id = insert(db, {
      checked,
      tier: decision.tier,
      origin: original.origin,
      taskId: original.taskId,
      contextPackId: original.contextPackId,
      documentIdsJson: original.documentIdsJson,
      rationale:
        original.kind === "email.send"
          ? withoutHold(original.rationale)
          : original.rationale,
      injectionJson: original.injectionJson,
      editedFrom: originalId,
    })
    record(db, {
      intentId: id,
      from: null,
      to: "proposed",
      actor,
      reason: "edited",
      action: "intent.proposed",
      detailHash: payloadHash({
        from: null,
        to: "proposed",
        reason: "edited",
        payload_hash: checked.hash,
        edited_from: originalId,
      }),
    })
    applyTier(db, id, decision)
    return id
  })
  return {
    ok: true,
    intentId: id,
    tier: decision.tier,
    state: "pending",
    payloadHash: checked.hash,
  }
}

/** The reason on the history row the owner's discard of an altered intent leaves. */
export const ALTERED_DISCARDED = "altered_discarded"

/**
 * Settles an intent that failed because it was altered, at the owner's word: an audit row and a
 * history entry from failed to failed. The state does not change and nothing is sent.
 */
export function recordAlteredDiscarded(
  db: DatabaseSync,
  intentId: string
): void {
  atomically(db, () => {
    const intent = stored(db, intentId)
    if (intent?.state !== "failed")
      throw new Error("only a failed intent can be discarded")
    record(db, {
      intentId,
      from: "failed",
      to: "failed",
      actor: "approver",
      reason: ALTERED_DISCARDED,
      action: "altered.discarded",
      detailHash: transitionDetail(
        "failed",
        "failed",
        ALTERED_DISCARDED,
        intent.payloadHash
      ),
    })
  })
}

/**
 * The live or finished intent that is the same proposal as `originalId` was when it was signed, and
 * was stored after it: someone asked again. Proposing it once more would do it twice.
 */
export function proposedAgain(
  db: DatabaseSync,
  originalId: string,
  signedJson: string
): boolean {
  const checked = check(JSON.parse(signedJson))
  if (!checked.ok) return false
  return db
    .prepare(
      `SELECT payload_json FROM intents
       WHERE kind = ? AND state IN ('proposed', 'pending', 'approved', 'executed')
         AND json_valid(payload_json)
         AND rowid > (SELECT rowid FROM intents WHERE id = ?)`
    )
    .all(checked.intent.kind, originalId)
    .some(isSameProposal(checked.intent))
}

/**
 * Proposes what the owner had signed of an altered intent again, byte for byte, as a new pending
 * intent. Policy re-runs on it as it stands now: forbidden is refused, and anything else waits for
 * a passkey, whatever the kind's own tier says. The altered row's unsigned notes are left behind,
 * since they may have been altered too; its injection warning is kept. The caller holds the
 * transaction and has checked `signedJson` against the signature.
 */
export function proposeSignedAgain(
  db: DatabaseSync,
  policy: Policy,
  originalId: string,
  signedJson: string,
  messagesRefusal?: MessagesSendRefusalCode
):
  | { ok: true; intentId: string }
  | { ok: false; code: "invalid_payload" | "forbidden" } {
  const original = stored(db, originalId)
  if (original === undefined) throw new Error(`unknown intent ${originalId}`)
  const checked = check(JSON.parse(signedJson))
  if (
    !checked.ok ||
    checked.canonical !== signedJson ||
    !injectionReadable(original.injectionJson)
  )
    return { ok: false, code: "invalid_payload" }
  if (
    messagesRefusal !== undefined ||
    intentTier(db, policy, checked.intent).tier === "forbidden"
  )
    return { ok: false, code: "forbidden" }
  const id = insert(db, {
    checked,
    tier: "approval",
    origin: original.origin,
    taskId: original.taskId,
    contextPackId: null,
    documentIdsJson: null,
    rationale: null,
    injectionJson: original.injectionJson,
    editedFrom: null,
  })
  record(db, {
    intentId: id,
    from: null,
    to: "proposed",
    actor: "approver",
    reason: "resent",
    action: "intent.proposed",
    detailHash: payloadHash({
      from: null,
      to: "proposed",
      reason: "resent",
      payload_hash: checked.hash,
      resend_of: originalId,
    }),
  })
  applyTier(db, id, { tier: "approval" })
  return { ok: true, intentId: id }
}

/**
 * Records an undo by the executor (#12): an audit row and a history entry from executed to
 * executed with reason `undone`. The intent's state does not change. `detailHash` is the
 * executor's hash over the inverse operation and its result.
 */
export function recordUndo(
  db: DatabaseSync,
  intentId: string,
  detailHash: string
): void {
  atomically(db, () => {
    const intent = stored(db, intentId)
    if (intent === undefined) throw new Error(`unknown intent ${intentId}`)
    if (intent.state !== "executed") {
      throw new Error(
        `only an executed intent can be undone, not ${intent.state}`
      )
    }
    record(db, {
      intentId,
      from: "executed",
      to: "executed",
      actor: "executor",
      reason: "undone",
      action: "intent.undo",
      detailHash,
    })
  })
}

/** State and tier of one intent; no payload. */
export function intentStatus(
  db: DatabaseSync,
  intentId: string
): IntentStatus | undefined {
  const intent = stored(db, intentId)
  return intent === undefined
    ? undefined
    : { state: intent.state, tier: intent.tier }
}

/**
 * One intent as the intent API shows it: kind, tier, state and edited_from; no payload. The API
 * adds `discarded` (draftDiscarded in draft-discard.ts).
 */
export function intentSummary(
  db: DatabaseSync,
  intentId: string
): Omit<GateIntentStatus, "discarded"> | undefined {
  const row = db
    .prepare(
      "SELECT id, kind, tier, state, edited_from FROM intents WHERE id = ?"
    )
    .get(intentId)
  if (row === undefined) return undefined
  return {
    id: String(row["id"]),
    kind: String(row["kind"]),
    tier: toTier(row["tier"]),
    state: toState(row["state"]),
    edited_from: optionalText(row["edited_from"]),
  }
}

/** The intent's transitions, oldest first, read from its audit_log rows. */
export function intentHistory(
  db: DatabaseSync,
  intentId: string
): IntentHistoryEntry[] {
  return db
    .prepare(
      `SELECT a.ts, a.actor, e.from_state, e.to_state, e.reason
       FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq
       WHERE e.intent_id = ? ORDER BY e.audit_seq ASC`
    )
    .all(intentId)
    .map((row) => {
      const from = row["from_state"]
      const reason = optionalText(row["reason"])
      const entry: IntentHistoryEntry = {
        at: String(row["ts"]),
        from: from === null ? null : toState(from),
        to: toState(row["to_state"]),
        actor: member(row["actor"], ACTORS, "audit actor"),
      }
      return reason === null ? entry : { ...entry, reason }
    })
}

/** Intents waiting for an approval, oldest first; no payload. */
export function pendingIntents(db: DatabaseSync): PendingIntentSummary[] {
  return db
    .prepare(
      "SELECT id, kind, tier, origin, created_at, edited_from, rationale, injection_reasons_json, payload_json FROM intents WHERE state = 'pending' ORDER BY created_at ASC, rowid ASC"
    )
    .all()
    .map((row) => {
      const editedFrom = optionalText(row["edited_from"])
      const rationale = optionalText(row["rationale"])
      const injection = injectionOf(optionalText(row["injection_reasons_json"]))
      let messageSha256: string | undefined
      if (
        (row["kind"] === "email.reply" || row["kind"] === "email.forward") &&
        typeof row["payload_json"] === "string"
      ) {
        const payload: unknown = JSON.parse(row["payload_json"])
        const checked = validateIntent(payload)
        if (
          checked.ok &&
          (checked.value.kind === "email.reply" ||
            checked.value.kind === "email.forward")
        ) {
          messageSha256 = checked.value.args.messageSha256
        }
      }
      let title: string | undefined
      let subtitle: string | undefined
      if (
        row["kind"] === "confirm.field" &&
        typeof row["payload_json"] === "string"
      ) {
        try {
          const payload = JSON.parse(String(row["payload_json"])) as unknown as
            ConfirmFieldIntent | undefined
          const args = payload?.args
          if (args && typeof args === "object") {
            const docTitle = args.documentTitle
              ? `${String(args.documentTitle)} `
              : ""
            const fieldLabel = String(args.field ?? "").replace(/_/g, " ")
            const rawVal =
              args.value && typeof args.value === "object"
                ? String(args.value.raw ?? "")
                : ""
            title = `Confirm ${docTitle}${fieldLabel}: ${rawVal}`
            const docSource = args.documentSource
              ? String(args.documentSource)
              : "a scan"
            subtitle = `Read from ${docSource} · ${String(Math.round(Number(args.confidence) * 100))}% sure`
          }
        } catch {
          // Ignore unparseable payload for display title
        }
      } else if (
        row["kind"] === "file.delete" &&
        typeof row["payload_json"] === "string"
      ) {
        try {
          const payload = JSON.parse(String(row["payload_json"])) as unknown as
            FileDeleteIntent | undefined
          const args = payload?.args
          if (args && typeof args === "object") {
            title = args.path
              ? `Move to Eido Trash: ${args.path}`
              : "Move to Eido Trash"
            if (args.root && args.path) {
              subtitle = `${args.root}/${args.path}`
            }
          }
        } catch {
          // Ignore unparseable payload for display title
        }
      }
      const summary: PendingIntentSummary = {
        id: String(row["id"]),
        kind: String(row["kind"]),
        tier: member(row["tier"], PENDING_TIER, "pending tier"),
        state: "pending",
        origin: toOrigin(row["origin"]),
        createdAt: String(row["created_at"]),
      }
      return {
        ...summary,
        ...(editedFrom === null ? {} : { editedFrom }),
        ...(rationale === null ? {} : { rationale }),
        ...(injection === null ? {} : { injection }),
        ...(messageSha256 === undefined ? {} : { messageSha256 }),
        ...(title === undefined ? {} : { title }),
        ...(subtitle === undefined ? {} : { subtitle }),
        ...(batchEligible(row["kind"], row["injection_reasons_json"])
          ? { batchEligible: true as const }
          : {}),
      }
    })
}

/** The stored injection flag; null for an intent from clean material. */
function injectionOf(json: string | null): GateIntentInjection | null {
  if (json === null) return null
  const checked = validateGateIntentInjection(JSON.parse(json))
  if (!checked.ok) throw new Error("stored injection flag is not valid")
  return checked.value
}

function injectionReadable(json: string | null): boolean {
  try {
    injectionOf(json)
    return true
  } catch {
    return false
  }
}

function documentIds(json: string | null): string[] {
  if (json === null) return []
  const value: unknown = JSON.parse(json)
  if (
    !Array.isArray(value) ||
    !value.every((entry): entry is string => typeof entry === "string")
  ) {
    throw new Error("stored document ids are not a list of strings")
  }
  return value
}

/** The approval card's fields for one intent besides payload and nonce; undefined when unknown. */
export function approvalCard(
  db: DatabaseSync,
  intentId: string
): ApprovalCard | undefined {
  const row = db
    .prepare(
      "SELECT kind, origin, context_pack_id, document_ids_json, edited_from, rationale, injection_reasons_json FROM intents WHERE id = ?"
    )
    .get(intentId)
  if (row === undefined) return undefined
  return {
    kind: String(row["kind"]),
    origin: toOrigin(row["origin"]),
    contextPackId: optionalText(row["context_pack_id"]),
    documentIds: documentIds(optionalText(row["document_ids_json"])),
    editedFrom: optionalText(row["edited_from"]),
    rationale: optionalText(row["rationale"]),
    gateRationale: isRemoteIntent(db, intentId),
    injection: injectionOf(optionalText(row["injection_reasons_json"])),
  }
}
