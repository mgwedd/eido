import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import {
  appleEventDatesError,
  KIND_ACCESS,
  validateGateIntentInjection,
  validateIntent,
} from "@eido/schemas"
import type {
  AccessConfirm,
  ConfirmFieldIntent,
  FileDeleteIntent,
  GateAccessWaiting,
  GateAuditAction,
  GateIntentInjection,
  GateIntentStatus,
  Intent,
} from "@eido/schemas"
import {
  decidedBefore,
  draftNote,
  givesSecret,
  domainsProblem,
  emailNote,
  emailWarnings,
  textNote,
  recipientDomains,
  judgeEmail,
  saidBefore,
  warningsIn,
  EMAILS_UNASKED_PER_DAY,
} from "./assistant/email-rules"
import type {
  EmailHold,
  EmailRule,
  EmailVerdict,
} from "./assistant/email-rules"
import { append } from "./audit"
import { canonicalize, hashCanonicalString, payloadHash } from "./canonical"
import { issueCurrentNonce } from "./nonces"
import { batchEligible } from "./batch-kinds"
import {
  confirmRow,
  confirmStored,
  decideStep,
  EIDO,
  REMOTE_ASSISTANT,
  tappedAlone,
  unaskedKind,
} from "./decisions/places"
import type { StepRules } from "./decisions/places"
import { stepRules } from "./decisions/step-rules"
import {
  escalateInjected,
  escalateProactive,
  intentTier,
  kindTier,
} from "./policy"
import { intentBindings } from "./connectors"
import { requireControlState } from "./control-checkpoint"
import type { Policy, Tier, TierDecision } from "./policy"
import type { MessagesSendCheck } from "./messages/proposal"
import type { MessagesSendRefusalCode } from "./messages/refusal"
import { emailsLetGoSince, markEmailLetGo } from "./email-rule-mark"
import {
  ALTERED_DISCARDED,
  isSettledReason,
  RESOLVED_NOT_HAPPENED,
} from "./settled-reasons"
import { intactIntent, intentIn, isIntact } from "./stored-intent"
import { encodedField } from "./mail-read-back"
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
   * For a `messages.send`: why the conversation cannot be sent to (it is closed, a group, unknown,
   * or its participants changed), or the recipient's Contacts name. The reader is asynchronous and
   * `propose` is not, so the route asks it first. A text without this check is forbidden.
   */
  messages?: MessagesSendCheck
  /**
   * Who proposes it: eido itself unless a connector outside the Mac does (ADR 0023). The owner's
   * access rules say what each party may do, and only for a kind KIND_ACCESS lets it run unasked,
   * and for an email within the email checks, does anything a connector proposes run without them.
   */
  party?: string
  /** Nothing here can run it now, so it waits whatever the rules say. */
  waits?: true
  /** How many of this party's proposals of this kind may wait at once; one more is not stored. */
  mostWaiting?: number
  /**
   * It holds something its party is not shown, so it is never answered as the same as one that
   * waits: that would tell them what it holds.
   */
  apart?: true
}

export type ProposeResult =
  | {
      ok: true
      intentId: string
      tier: Tier
      state: IntentState
      payloadHash: string
      /** Identical to one the same party already has waiting: nothing new was stored. */
      duplicate?: true
      /** Why this email goes without asking. */
      emailRule?: EmailRule
    }
  | { ok: false; code: "invalid_payload"; errors: string[] }
  /** The rules let this party only look, or too much of its own waits already. Nothing was stored. */
  | { ok: false; code: "closed" | "too_many_waiting"; errors: string[] }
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
  /** How the owner approves it (`confirmOf`). */
  confirm: AccessConfirm
  /** A tap approves it only by itself (`tappedAlone`). */
  alone?: true
}

/** What the approval card shows besides the payload: no payload, nonce or hash. */
export type ApprovalCard = {
  kind: string
  /** Who asked for it: eido, or a party of the access rules. */
  party: string
  origin: IntentOrigin
  contextPackId: string | null
  documentIds: string[]
  editedFrom: string | null
  rationale: string | null
  /** The sentences of the gate's own rationale that warn. */
  warnings: string[]
  injection: GateIntentInjection | null
  confirm: AccessConfirm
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
  party: string | null
}

function stored(db: DatabaseSync, id: string): StoredIntent | undefined {
  const row = db
    .prepare(
      "SELECT id, kind, payload_hash, tier, state, origin, task_id, context_pack_id, document_ids_json, rationale, injection_reasons_json, party FROM intents WHERE id = ?"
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
    party: optionalText(row["party"]),
  }
}

/** What the intent stored under `id` holds; undefined when there is none or its text was altered. */
function storedPayload(db: DatabaseSync, id: string): Intent | undefined {
  const row = db
    .prepare("SELECT payload_json, payload_hash FROM intents WHERE id = ?")
    .get(id)
  return row === undefined ? undefined : intactIntent(row)
}

type MessagesSend = Extract<Intent, { kind: "messages.send" }>

/** Whether two sends name the same conversation, recipient and service. */
const sameRecipient = (
  before: Intent | undefined,
  next: MessagesSend
): boolean =>
  before?.kind === "messages.send" &&
  before.args.conversation === next.args.conversation &&
  before.args.to === next.args.to &&
  before.args.service === next.args.service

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

/** The field of an email that would reach a header with an encoded word in it (RFC 2047). */
function encodedHeader(intent: Intent): string | undefined {
  switch (intent.kind) {
    case "email.send":
    case "email.draft": {
      const { to, cc, bcc, subject } = intent.args
      return encodedField({ to, cc, bcc, subject })
    }
    case "email.reply":
      return encodedField({ to: intent.args.to, cc: intent.args.cc })
    case "email.forward":
      return encodedField({ to: intent.args.to })
    default:
      return undefined
  }
}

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
  const encoded = encodedHeader(result.value)
  if (encoded !== undefined)
    return {
      ok: false,
      errors: [
        `$.args.${encoded}: holds an encoded word, which a mail app shows as something else`,
      ],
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

const NAME_IS_THE_GATES = "$.args.name: only the gate sets it"

/**
 * A text with the recipient's Contacts name as the gate found it. The owner reads the name beside
 * the handle, so it is inside the signed payload, and one that came with the proposal is refused.
 */
function withRecipientName(
  checked: Checked,
  name: string | undefined
): Checked {
  if (!checked.ok || checked.intent.kind !== "messages.send") return checked
  const { args } = checked.intent
  if (args.name !== undefined) return { ok: false, errors: [NAME_IS_THE_GATES] }
  return name === undefined
    ? checked
    : check({ ...checked.intent, args: { ...args, name } })
}

/**
 * An edited text keeps the name the gate gave the first one, whether or not the edit repeats it.
 * Any other name is refused.
 */
function withKeptName(checked: Checked, before: Intent | undefined): Checked {
  if (!checked.ok || checked.intent.kind !== "messages.send") return checked
  const kept = before?.kind === "messages.send" ? before.args.name : undefined
  const { args } = checked.intent
  return args.name !== undefined && args.name === kept
    ? checked
    : withRecipientName(checked, kept)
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
  party: string | null
}

function insert(db: DatabaseSync, intent: NewIntent): string {
  const id = randomUUID()
  db.prepare(
    `INSERT INTO intents (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, document_ids_json, rationale, injection_reasons_json, party, reason, created_at)
     VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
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
    intent.party,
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
 * Who proposed an intent, or the one it was made from: by the owner's edit, or from what they had
 * approved of an altered one. eido when no connector did.
 */
export function partyOf(db: DatabaseSync, intentId: string): string {
  let id = intentId
  let party: string | null = null
  for (;;) {
    const row = db
      .prepare(
        `SELECT coalesce(i.edited_from, r.original_id) AS made_from, i.party FROM intents i
         LEFT JOIN altered_resends r ON r.intent_id = i.id WHERE i.id = ?`
      )
      .get(id)
    if (row === undefined) return EIDO
    party ??= optionalText(row["party"])
    const from = optionalText(row["made_from"])
    if (from === null) break
    id = from
  }
  const remote =
    db
      .prepare(
        `SELECT 1 FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq + 1
         WHERE e.intent_id = ? AND e.from_state IS NULL AND a.action = ? AND a.target = ?`
      )
      .get(id, REMOTE_MARK, id) !== undefined
  // Only the remote assistant proposed anything before the party was stored.
  return remote ? (party ?? REMOTE_ASSISTANT) : EIDO
}

/** The altered intent that this one, or the one it is an edit of, puts up again. */
function alteredBehind(db: DatabaseSync, intentId: string): string | undefined {
  const row = db
    .prepare(
      `WITH RECURSIVE made (id) AS (
         SELECT ? UNION
         SELECT i.edited_from FROM intents i JOIN made m ON i.id = m.id
         WHERE i.edited_from IS NOT NULL)
       SELECT r.original_id FROM altered_resends r JOIN made m ON r.intent_id = m.id`
    )
    .get(intentId)
  return row === undefined ? undefined : String(row["original_id"])
}

/**
 * Whether an intent is what the owner had approved of an altered one, put up again, or an edit of
 * that: it takes a new signature, whatever its kind (ADR 0024).
 */
export function putUpAgain(db: DatabaseSync, intentId: string): boolean {
  return alteredBehind(db, intentId) !== undefined
}

/** How a stored step is confirmed: as its row says, except that what was altered is always signed. */
export function confirmOf(
  db: DatabaseSync,
  intentId: string,
  row: Record<string, unknown>
): AccessConfirm {
  return putUpAgain(db, intentId) ? "passkey" : confirmStored(confirmRow(row))
}

/**
 * Why a step ended that the owner's rules stopped letting its proposer take. For the owner: a
 * connector is not told (`remoteIntentStatus`).
 */
export const CLOSED_REASON = "closed"
/** Why a step failed that the app it was for did not take. */
export const FAILED_REASON = "upstream_error"

/** Why a resend ended when the same change was asked for again. */
export const AGAIN_REASON = "already_again"

/** The reasons only the owner is told (`remoteIntentStatus`). */
const UNTOLD_REASONS: readonly (string | null)[] = [
  CLOSED_REASON,
  AGAIN_REASON,
  ALTERED_DISCARDED,
]

/** The one reason of a text that its proposer is told: whether it went is not known. */
const UNKNOWN_OUTCOME = "outcome_unknown"

/**
 * The state of an intent this party proposed, with a reason code; no payload, no text. An intent
 * the owner edited, or whose approved version they put up again, is followed to its replacement,
 * so an assistant does not propose again what is on its way. Undefined for an unknown intent and
 * for one someone else proposed, so the two read the same.
 *
 * Of a text it says only that it did not go, and not why: that the owner closed the conversation or
 * the person, or that somebody joined it, is not the proposer's to know.
 */
export function remoteIntentStatus(
  db: DatabaseSync,
  intentId: string,
  party: string
): { state: IntentState; reason?: string; edited?: true } | undefined {
  if (party === EIDO || partyOf(db, intentId) !== party) return undefined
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
  // Left out: what Things or Reminders holds, what the owner closed, that another party may have
  // asked for the same, and that the owner discarded what was altered. A proposal the gate let go
  // so reads as one they turned down, and one they had said yes to and closed before it ran as one
  // that did not work.
  const reason =
    intent.kind === "messages.send" && stated !== UNKNOWN_OUTCOME
      ? null
      : stated === CLOSED_REASON && intent.state === "failed"
        ? FAILED_REASON
        : isSettledReason(stated) || UNTOLD_REASONS.includes(stated)
          ? null
          : stated
  return {
    state: intent.state,
    // Only a code leaves the gate: anything that is not one is dropped.
    ...(reason !== null && /^[a-z0-9_]{1,64}$/.test(reason) ? { reason } : {}),
    ...(edited ? { edited: true as const } : {}),
  }
}

/**
 * What makes a proposal the same as another. How eido counts an email's domains is the owner's
 * answer and not part of what was proposed, so a changed answer makes no second email of it. Nor
 * does a changed Contacts name make a second text.
 */
function proposalHash(intent: Intent): string {
  if (intent.kind === "messages.send") {
    const { conversation, to, service, text } = intent.args
    return payloadHash({ ...intent, args: { conversation, to, service, text } })
  }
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

/** Whether a payload is the same proposal; one that cannot be read is not. */
const holdsSame = (intent: Intent) => {
  const hash = proposalHash(intent)
  return (json: unknown): boolean => {
    const other = intentIn(json)
    return other !== undefined && proposalHash(other) === hash
  }
}

/** Whether a row, with its payload, holds the same proposal. */
const isSameProposal = (intent: Intent) => {
  const same = holdsSame(intent)
  return (row: Record<string, unknown>) => same(row["payload_json"])
}

/** The documents a proposal is about, as they are stored. */
const aboutJson = (
  documentIds: readonly string[] | undefined
): string | null =>
  documentIds === undefined ? null : JSON.stringify(documentIds)

/**
 * Whether a row is about the same documents. A proposer that learned that its words already wait for
 * another item would learn that both items are with one person.
 */
const isAbout =
  (documentIds: readonly string[] | undefined) =>
  (row: Record<string, unknown>): boolean =>
    optionalText(row["document_ids_json"]) === aboutJson(documentIds)

/**
 * Whether what the party first proposed, before any edit of the owner's, is this same proposal. An
 * edit holds the owner's words, and nobody is told them, not even that a guess at them was right.
 */
function firstAlike(
  db: DatabaseSync,
  intentId: string,
  same: (row: Record<string, unknown>) => boolean
): boolean {
  const first = db
    .prepare(
      `WITH RECURSIVE before (id, edited_from, payload_json) AS (
         SELECT id, edited_from, payload_json FROM intents WHERE id = ?
         UNION SELECT i.id, i.edited_from, i.payload_json
           FROM intents i JOIN before b ON i.id = b.edited_from)
       SELECT payload_json FROM before WHERE edited_from IS NULL`
    )
    .get(intentId)
  return first !== undefined && same(first)
}

/** What this party has waiting of one kind, oldest first, with what it holds. */
const waitingOf = (
  db: DatabaseSync,
  kind: Intent["kind"],
  party: string
): Record<string, unknown>[] =>
  db
    .prepare(
      "SELECT id, payload_json, document_ids_json, created_at FROM intents WHERE state = 'pending' AND kind = ? ORDER BY rowid ASC"
    )
    .all(kind)
    .filter((row) => partyOf(db, String(row["id"])) === party)

// Written once for each step a connector proposed that ran without asking, so Activity says so.
const AUTO_MARK = "intent.remote_auto"

/** What eido says of an email: whether it goes, or what holds it, and all that warns about it. */
type EmailSays = {
  verdict?: EmailVerdict | undefined
  warnings: readonly EmailHold[]
}

/**
 * What the owner's rules and the email checks say of an email another party proposed, then the daily
 * limit. Runs inside the transaction that stores the email. `edited` is the card it replaces.
 */
function emailSays(
  db: DatabaseSync,
  policy: Policy,
  input: Pick<ProposeInput, "party" | "origin" | "injection" | "waits">,
  intent: Intent,
  edited?: string
): EmailSays {
  const party = input.party ?? EIDO
  if (intent.kind !== "email.send" || party === EIDO) return { warnings: [] }
  const access = { ...stepRules(db), party }
  const decided = decidedBefore(db, intent, edited)
  const verdict = (): EmailVerdict | undefined => {
    if (
      input.waits === true ||
      input.origin !== "reactive" ||
      unaskedKind(intent.kind, party) !== "rules"
    )
      return undefined
    if (intent.sensitivity !== undefined || input.injection !== undefined)
      return { go: false, hold: "sensitive_text" }
    const judged = judgeEmail(db, access, intent, policy.sensitivity)
    if (!judged.go) return judged
    // What the owner turned down, or what already went, needs them again.
    const [hold] = decided
    if (hold !== undefined) return { go: false, hold }
    const dayAgo = new Date(Date.now() - 86_400_000).toISOString()
    return emailsLetGoSince(db, dayAgo) >= EMAILS_UNASKED_PER_DAY
      ? { go: false, hold: "daily_limit" }
      : judged
  }
  return {
    verdict: verdict(),
    warnings: emailWarnings(db, access, intent, decided),
  }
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
  return (input.party ?? EIDO) !== EIDO &&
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
  const validated = withRecipientName(
    domainsAsCounted(db, input, check(withoutEmptyLists(intentToValidate))),
    input.messages?.refusal === undefined ? input.messages?.name : undefined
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
  const party = input.party ?? EIDO
  const outside = party !== EIDO
  const result = atomically(db, () => {
    const tiered = intentTier(db, policy, checked.intent, party)
    // Whoever may only look cannot fill the owner's list either: refused before anything is stored.
    if (outside && tiered.tier === "forbidden" && tiered.reason === "closed")
      return undefined
    const base: TierDecision =
      tiered.tier !== "forbidden" &&
      checked.intent.kind === "messages.send" &&
      (input.messages === undefined || input.messages.refusal !== undefined)
        ? {
            tier: "forbidden",
            reason: input.messages?.refusal ?? "conversation_not_allowed",
          }
        : tiered
    const asked = escalateInjected(
      escalateProactive(base, input.origin),
      input.injection !== undefined || input.waits === true
    )
    // A draft goes to the mail provider as it is saved, so one with a password in it is read first.
    const secretDraft =
      asked.tier === "auto" &&
      checked.intent.kind === "email.draft" &&
      givesSecret(checked.intent.args)
    const escalated: TierDecision = secretDraft ? { tier: "approval" } : asked
    // Only a proposal that would wait can be let go, never one that is forbidden.
    const { verdict, warnings }: EmailSays =
      escalated.tier === "approval"
        ? emailSays(db, policy, input, checked.intent)
        : { warnings: [] }
    const decision: TierDecision =
      verdict?.go === true ? { tier: "auto" } : escalated
    // The same change already waits for the owner: answer with it instead of queuing and
    // notifying again.
    const queued =
      outside && decision.tier !== "forbidden"
        ? waitingOf(db, checked.intent.kind, party)
        : []
    const same = isSameProposal(checked.intent)
    const twin =
      input.apart === true
        ? undefined
        : queued.find(
            (row) =>
              isAbout(input.documentIds)(row) &&
              same(row) &&
              firstAlike(db, String(row["id"]), same)
          )
    const waiting =
      twin === undefined ? undefined : stored(db, String(twin["id"]))
    if (
      waiting === undefined &&
      decision.tier === "approval" &&
      queued.length >= (input.mostWaiting ?? Infinity)
    )
      return "too_many_waiting"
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
        emailRule: undefined,
      }
    }
    const id = insert(db, {
      checked,
      tier: decision.tier,
      origin: input.origin,
      taskId: input.taskId ?? null,
      contextPackId,
      documentIdsJson: aboutJson(input.documentIds),
      // The owner reads on the card why their rules did not let an email go. The assistant is not
      // told: it would learn what to leave out.
      rationale:
        checked.intent.kind === "email.send" && verdict?.go !== true
          ? emailNote(
              db,
              input.rationale,
              checked.intent,
              verdict?.hold,
              warnings
            )
          : checked.intent.kind === "email.draft" && secretDraft
            ? draftNote(input.rationale, checked.intent.args)
            : checked.intent.kind === "messages.send" && outside
              ? textNote(input.rationale, checked.intent.args.text)
              : input.rationale || null,
      injectionJson:
        input.injection === undefined ? null : JSON.stringify(input.injection),
      editedFrom: null,
      party: outside ? party : null,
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
    if (outside)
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
          reason: "proactive",
          payload_hash: checked.hash,
          origin: input.origin,
        }),
      })
    }
    if (outside && escalated.tier === "auto")
      append(db, {
        actor: "policy",
        action: AUTO_MARK,
        target: id,
        detailHash: payloadHash({ payload_hash: checked.hash }),
      })
    if (verdict?.go === true) markEmailLetGo(db, id, checked.hash, verdict.rule)
    applyTier(db, id, decision)
    return {
      id,
      decision,
      waiting: undefined,
      emailRule: verdict?.go === true ? verdict.rule : undefined,
    }
  })
  if (result === undefined)
    return {
      ok: false,
      code: "closed",
      errors: ["the owner's rules do not let you do this"],
    }
  if (result === "too_many_waiting")
    return {
      ok: false,
      code: result,
      errors: ["too many of these already wait for the owner"],
    }
  const { id, decision, waiting, emailRule } = result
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
    ...(emailRule === undefined ? {} : { emailRule }),
  }
}

/**
 * The party's newest proposal that is the same as this one and was sent after `after`, or that was
 * let go at any time and has no known end. A remote client that lost an answer asks again; for an email
 * that would send it twice.
 */
export function recentRemoteTwin(
  db: DatabaseSync,
  intent: Intent,
  party: string,
  after: string,
  documentIds?: readonly string[]
): { id: string; state: IntentState } | undefined {
  const rows = db
    .prepare(
      `SELECT id, state, payload_json, document_ids_json FROM intents i WHERE kind = ?
         AND (state = 'approved' OR (state = 'executed' AND EXISTS (
           SELECT 1 FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq
           WHERE e.intent_id = i.id AND e.to_state = 'executed' AND a.ts > ?)))
       ORDER BY rowid DESC`
    )
    .all(intent.kind, after)
  const same = isSameProposal(intent)
  const row = rows
    .filter(isAbout(documentIds))
    .filter(same)
    .find((candidate) => {
      const id = String(candidate["id"])
      return partyOf(db, id) === party && firstAlike(db, id, same)
    })
  return row === undefined
    ? undefined
    : { id: String(row["id"]), state: toState(row["state"]) }
}

/** Whether two texts read the same, whatever their case and spacing. */
const readsAs = (text: string): string =>
  text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim()

/**
 * Whether the owner turned down or changed, after `after`, a text of this party with these words
 * about this item. Words the owner wrote in it are not told apart from any others: not even that a
 * guess at them was right.
 */
export function textTurnedDown(
  db: DatabaseSync,
  { item, text, party }: { item: string; text: string; party: string },
  after: string
): boolean {
  return db
    .prepare(
      `SELECT id, payload_json FROM intents i
       WHERE kind = 'messages.send' AND state = 'rejected' AND document_ids_json = ?
         AND edited_from IS NULL
         AND EXISTS (
           SELECT 1 FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq
           WHERE e.intent_id = i.id AND e.to_state = 'rejected'
             AND a.actor = 'approver' AND a.ts > ?)`
    )
    .all(aboutJson([item]), after)
    .some((row) => {
      const other = validateIntent(JSON.parse(String(row["payload_json"])))
      return (
        other.ok &&
        other.value.kind === "messages.send" &&
        readsAs(other.value.args.text) === readsAs(text) &&
        partyOf(db, String(row["id"])) === party
      )
    })
}

/**
 * Lets go of a waiting intent whose proposer the owner's rules now let only look, and says whether
 * it did. Closing a line needs no passkey, so what it stops needs none either.
 */
export function expireClosed(
  db: DatabaseSync,
  intentId: string,
  rules: () => StepRules = () => stepRules(db)
): boolean {
  return atomically(db, () => {
    if (stored(db, intentId)?.state !== "pending") return false
    // Rules that cannot be read now have not closed anything.
    requireControlState(db)
    const intent = storedPayload(db, intentId)
    if (
      intent === undefined ||
      intent.kind === "confirm.field" ||
      decideStep(rules(), partyOf(db, intentId), intent).act > 0
    )
      return false
    return (
      decidePending(db, intentId, "rejected", "system", {
        reason: CLOSED_REASON,
      }) !== undefined
    )
  })
}

/**
 * How many steps wait for the owner's yes, by who asked and in which area: all that a closing can
 * let go of, or, with the rules it would leave, only those they no longer let be asked for.
 */
export function waitingSteps(
  db: DatabaseSync,
  closed?: StepRules
): GateAccessWaiting {
  const found = new Map<string, GateAccessWaiting[number]>()
  for (const row of db
    .prepare("SELECT id FROM intents WHERE state = 'pending' ORDER BY id")
    .all()) {
    const id = String(row["id"])
    const intent = storedPayload(db, id)
    if (intent === undefined || intent.kind === "confirm.field") continue
    const party = partyOf(db, id)
    if (closed !== undefined && decideStep(closed, party, intent).act > 0)
      continue
    const { area } = KIND_ACCESS[intent.kind]
    const key = `${party} ${area}`
    const same = found.get(key)
    if (same === undefined) found.set(key, { party, area, count: 1 })
    else same.count++
  }
  return [...found.values()]
}

/** `expireClosed` for everything that waits: called whenever the owner's rules change. */
export function expireAllClosed(db: DatabaseSync): number {
  let read: StepRules | undefined
  const rules = () => (read ??= stepRules(db))
  return db
    .prepare("SELECT id FROM intents WHERE state = 'pending'")
    .all()
    .filter((row) => expireClosed(db, String(row["id"]), rules)).length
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
    .prepare(
      "SELECT id, payload_json, payload_hash FROM intents WHERE state = 'pending'"
    )
    .all()
  for (const row of rows) {
    const intent = intactIntent(row)
    if (intent === undefined) continue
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
 * The note on a card whose words take the place of earlier ones. What the gate said of a remote
 * assistant's email or text, or of a draft, is said again of the words as they are now, so a warning goes
 * only once it no longer holds. `said` is the note there was, and `edited` the card it replaces.
 */
function noteAgain(
  db: DatabaseSync,
  policy: Policy,
  input: Pick<ProposeInput, "origin" | "injection" | "waits"> & {
    party: string
  },
  intent: Intent,
  said: string | null,
  edited?: string
): string | null {
  if (intent.kind === "email.draft")
    return draftNote(saidBefore(said), intent.args)
  if (input.party === EIDO) return said
  if (intent.kind === "messages.send")
    return textNote(saidBefore(said), intent.args.text)
  if (intent.kind !== "email.send") return said
  const { verdict, warnings } = emailSays(db, policy, input, intent, edited)
  return emailNote(
    db,
    saidBefore(said),
    intent,
    verdict?.go === false ? verdict.hold : undefined,
    warnings
  )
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
  const before =
    original === undefined ? undefined : storedPayload(db, originalId)
  const validated = withKeptName(check(withoutEmptyLists(newIntent)), before)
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
    !sameRecipient(before, checked.intent)
  )
    return refuse("forbidden", ["recipient_changed"])
  const problem =
    checked.intent.kind === "email.send"
      ? domainsProblem(checked.intent, before)
      : undefined
  if (problem !== undefined) return refuse("invalid_payload", [problem])
  const party = partyOf(db, originalId)
  // What a connector proposed and the owner is reading keeps waiting for them, whatever the rules
  // would let run. So does a draft: it may wait for what it holds, which the edit can take out.
  const decision = escalateInjected(
    escalateProactive(
      intentTier(db, policy, checked.intent, party),
      original.origin
    ),
    original.injectionJson !== null ||
      party !== EIDO ||
      original.kind === "email.draft"
  )
  if (decision.tier === "forbidden") {
    return refuse("forbidden", [decision.reason])
  }
  if (decision.tier !== original.tier) return refuse("tier_changed")
  const id = atomically(db, () => {
    const injection = injectionOf(original.injectionJson)
    const rationale = noteAgain(
      db,
      policy,
      {
        party,
        origin: original.origin,
        ...(injection === null ? {} : { injection }),
      },
      checked.intent,
      original.rationale,
      originalId
    )
    transition(db, originalId, "rejected", actor, "edited")
    const id = insert(db, {
      checked,
      tier: decision.tier,
      origin: original.origin,
      taskId: original.taskId,
      contextPackId: original.contextPackId,
      documentIdsJson: original.documentIdsJson,
      rationale,
      injectionJson: original.injectionJson,
      editedFrom: originalId,
      party: original.party,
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
 * Whether the same proposal as `signedJson` waits or runs, or ran or may have run since
 * `originalId` was stopped: someone asked again, and doing it once more would do it twice. A failed one counts
 * once its write was claimed, unless the owner said that it did not happen. It is compared by what
 * was approved too, since a write can fail because its row was altered while the call was out.
 * `exceptId` is the resend that is being checked.
 */
export function proposedAgain(
  db: DatabaseSync,
  originalId: string,
  signedJson: string,
  exceptId?: string
): boolean {
  const checked = check(JSON.parse(signedJson))
  if (!checked.ok) return false
  const same = holdsSame(checked.intent)
  return db
    .prepare(
      `SELECT i.payload_json, i.payload_hash, s.payload_json AS approved_json
       FROM intents i LEFT JOIN approved_payloads s ON s.intent_id = i.id
       WHERE i.kind = ? AND i.id IS NOT ?
         AND i.id <> ?
         AND (i.rowid > (SELECT rowid FROM intents WHERE id = ?)
           OR i.state IN ('proposed', 'pending', 'approved')
           OR EXISTS (SELECT 1 FROM intent_events y
                      WHERE y.intent_id = i.id AND y.to_state IN ('approved', 'executed')
                        AND y.audit_seq > (SELECT MIN(audit_seq) FROM intent_events
                                           WHERE intent_id = ? AND to_state = 'failed')))
         AND (i.state IN ('proposed', 'pending', 'approved', 'executed')
           OR (i.state = 'failed'
             AND EXISTS (SELECT 1 FROM execution_attempts x
                         WHERE x.intent_id = i.id AND x.direction = 'execute')
             AND NOT EXISTS (SELECT 1 FROM intent_events e
                             WHERE e.intent_id = i.id AND e.reason = '${RESOLVED_NOT_HAPPENED}')))`
    )
    .all(
      checked.intent.kind,
      exceptId ?? null,
      originalId,
      originalId,
      originalId
    )
    .some(
      (row) =>
        row["payload_hash"] === checked.hash ||
        same(row["payload_json"]) ||
        same(row["approved_json"])
    )
}

/**
 * Whether an intent puts up an altered change again that was asked for again meanwhile: checked
 * when it is approved and before it runs, since days may lie between.
 */
export function askedAgain(db: DatabaseSync, intentId: string): boolean {
  const original = alteredBehind(db, intentId)
  const row = db
    .prepare("SELECT payload_json, payload_hash FROM intents WHERE id = ?")
    .get(intentId)
  const own = row?.["payload_json"]
  // One that was altered is not approved and does not run, whatever was asked for since.
  return (
    original !== undefined &&
    isIntact(own, row?.["payload_hash"]) &&
    proposedAgain(db, original, own, intentId)
  )
}

/**
 * Lets go of a waiting resend when the same change was asked for again, and says whether it did:
 * that one waits, went out or may have, so this one must not (ADR 0024).
 */
export function expireAgain(db: DatabaseSync, intentId: string): boolean {
  return atomically(
    db,
    () =>
      stored(db, intentId)?.state === "pending" &&
      askedAgain(db, intentId) &&
      decidePending(db, intentId, "rejected", "system", {
        reason: AGAIN_REASON,
      }) !== undefined
  )
}

/**
 * Proposes what the owner had signed of an altered intent again, byte for byte, as a new pending
 * intent. Policy re-runs on it as it stands now: forbidden is refused, and anything else waits for
 * a passkey, whatever the kind's own tier says. The altered row's unsigned notes are left behind,
 * since they may have been altered too; its injection warning is kept, and the gate says again
 * itself what warns about the words that were approved. The caller holds the
 * transaction and has checked `signedJson` against the signature.
 */
export function proposeApprovedAgain(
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
  const party = partyOf(db, originalId)
  if (
    messagesRefusal !== undefined ||
    intentTier(db, policy, checked.intent, party).tier === "forbidden"
  )
    return { ok: false, code: "forbidden" }
  const id = insert(db, {
    checked,
    tier: "approval",
    origin: original.origin,
    taskId: original.taskId,
    contextPackId: null,
    documentIdsJson: null,
    // It waits because it is put up again, not for a reason of the rules, so only warnings are said.
    rationale: noteAgain(
      db,
      policy,
      { party, origin: original.origin, waits: true },
      checked.intent,
      null
    ),
    injectionJson: original.injectionJson,
    editedFrom: null,
    party: original.party,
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

/** The most waiting intents one list holds (its schema's `maxItems`). */
export const PENDING_LISTED = 500

/** How many intents wait for the owner. */
export const pendingCount = (db: DatabaseSync): number =>
  Number(
    db
      .prepare("SELECT count(*) AS n FROM intents WHERE state = 'pending'")
      .get()?.["n"]
  )

/** What one party may be told of a step that waits: that it does, and since when. */
export type StepTold = { count: boolean; when: boolean }

/** What waits, counted by kind, and since when, as far as `told` allows for each step. */
export function pendingByKind(
  db: DatabaseSync,
  told: (intent: Intent, party: string) => StepTold
): { kind: string; count: number; oldestAt: string | null }[] {
  const found = new Map<string, { count: number; oldestAt: string | null }>()
  for (const row of db
    .prepare(
      "SELECT id, created_at FROM intents WHERE state = 'pending' ORDER BY created_at"
    )
    .all()) {
    const id = String(row["id"])
    const intent = storedPayload(db, id)
    if (intent === undefined) continue
    const { count, when } = told(intent, partyOf(db, id))
    if (!count) continue
    const same = found.get(intent.kind) ?? { count: 0, oldestAt: null }
    found.set(intent.kind, {
      count: same.count + 1,
      oldestAt: same.oldestAt ?? (when ? String(row["created_at"]) : null),
    })
  }
  // By name: the order they came in would say which kind has waited longest.
  return [...found]
    .map(([kind, waiting]) => ({ kind, ...waiting }))
    .sort((a, b) => (a.kind < b.kind ? -1 : 1))
}

/**
 * Intents waiting for an approval, oldest first; no payload. Only the newest when more wait than a
 * list holds, so that however many an assistant proposes, the owner's Queue still loads.
 */
export function pendingIntents(db: DatabaseSync): PendingIntentSummary[] {
  return db
    .prepare(
      "SELECT id, kind, tier, origin, created_at, edited_from, rationale, injection_reasons_json, payload_json, payload_hash FROM intents WHERE state = 'pending' ORDER BY created_at DESC, rowid DESC LIMIT ?"
    )
    .all(PENDING_LISTED)
    .reverse()
    .map((row) => {
      const editedFrom = optionalText(row["edited_from"])
      const rationale = optionalText(row["rationale"])
      const injection = injectionOf(optionalText(row["injection_reasons_json"]))
      const intent = intactIntent(row)
      const messageSha256 =
        intent?.kind === "email.reply" || intent?.kind === "email.forward"
          ? intent.args.messageSha256
          : undefined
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
              ? `Move to eido trash: ${args.path}`
              : "Move to eido trash"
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
        confirm: confirmOf(db, String(row["id"]), row),
        ...(tappedAlone(confirmRow(row)) ? { alone: true as const } : {}),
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
  const rationale = optionalText(row["rationale"])
  const party = partyOf(db, intentId)
  return {
    kind: String(row["kind"]),
    party,
    origin: toOrigin(row["origin"]),
    contextPackId: optionalText(row["context_pack_id"]),
    documentIds: documentIds(optionalText(row["document_ids_json"])),
    editedFrom: optionalText(row["edited_from"]),
    rationale,
    warnings: party === EIDO || rationale === null ? [] : warningsIn(rationale),
    injection: injectionOf(optionalText(row["injection_reasons_json"])),
    confirm: confirmOf(db, intentId, row),
  }
}
