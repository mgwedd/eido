import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import {
  appleEventDatesError,
  APPROVAL_LASTS_MS,
  isFinalLapse,
  isLapseReason,
  KIND_ACCESS,
  KIND_LIFETIME,
  lapseOf,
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
  GateLapseReason,
  Intent,
  KnownPerson,
  Lifetime,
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
import {
  readSteeringSince,
  REPLIES_DAYS,
  rulesGive,
} from "./assistant/replies-choice"
import { append } from "./audit"
import { canonicalize, hashCanonicalString, payloadHash } from "./canonical"
import { RESTORED_ACTION } from "./control-db"
import { issueCurrentNonce } from "./nonces"
import { batchEligible } from "./batch-kinds"
import {
  confirmRow,
  confirmStored,
  decideStep,
  EIDO,
  readStep,
  REMOTE_ASSISTANT,
  stepDated,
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
import { ControlStateError, requireControlState } from "./control-checkpoint"
import type { Policy, Tier, TierDecision } from "./policy"
import type { MessagesSendCheck } from "./messages/proposal"
import type { MessagesSendRefusalCode } from "./messages/refusal"
import { emailsLetGoSince, markEmailLetGo } from "./email-rule-mark"
import { recipientErrors } from "./recipients"
import { sortProblem } from "./mail-sort/lists"
import { bindRequestKey, findRequestKey } from "./request-keys"
import type { RequestKey } from "./request-keys"
import { outdated, proposedBehind } from "./routines/behind"
import {
  ALTERED_DISCARDED,
  isSettledReason,
  NOT_AS_WRITTEN_REASON,
  NOT_KEPT_REASON,
  RESOLVED_NOT_HAPPENED,
} from "./settled-reasons"
import { intactIntent, intentIn, isIntact } from "./stored-intent"
import {
  AGAIN_NOTE,
  closedNote,
  filledInNote,
  filledInPeople,
} from "./stand-ins/card-note"
import { encodedField } from "./mail-read-back"
import type { SettledReason } from "./settled-reasons"
import { todoWords } from "./things/todo-words"
import { atomically } from "./transaction"
import { nameInText, onlyByStandIn, writtenTexts } from "./written"
import type { WrittenText } from "./written"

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
  /** The id core picked for the intent, so it can ask after one whose answer it never got. */
  id?: string
  intent: unknown
  origin: IntentOrigin
  taskId?: string
  contextPackId?: string
  documentIds?: readonly string[]
  /** The agent's display-only note; stored next to the intent, never hashed with it. */
  rationale?: string
  /** Why core flagged the source material; stored next to the intent, never hashed with it. */
  injection?: GateIntentInjection
  /** The owner said the request aloud. No spoken word approves a change, so it waits for them. */
  spoken?: true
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
  /** It waits whatever the rules say: nothing here can run it now, its proposer asked for that, or `wording` is set. */
  waits?: true
  /** How many of this party's proposals of this kind may wait at once; one more is not stored. */
  mostWaiting?: number
  /** The name the caller gave this before its first try: asked for again, nothing new is made. */
  requestKey?: RequestKey
  /**
   * When the event it changes begins as it stands now, where the payload does not say: such a
   * change lapses then.
   */
  eventStart?: string
  /**
   * What tells the party's own words from others, when it named people only by their stand-ins
   * (ADR 0025, `ReaderPeople.wording`). Only the same words then count as the same proposal, so
   * naming the right person outright is never answered with the proposal that a stand-in made.
   */
  wording?: string
  /** The texts the party wrote, by field and cut where eido put a name in (written.ts). */
  written?: readonly WrittenText[]
  /** Whom eido put in, for the owner's card alone (`stand-ins/card-note.ts`). */
  filledIn?: readonly KnownPerson[]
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
      /** The request key already names this one: nothing was stored or runs again. */
      repeated?: true
    }
  /** The request key names something else. Nothing was stored. */
  | { ok: false; code: "key_reused"; errors: string[] }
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
  // The gate itself ends one that never began to run (`letGo`).
  approved: {
    executed: ["executor", "approver"],
    failed: ["executor", "approver", "system"],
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

/** What a proposal keeps of the stand-ins in it, as its row holds it (control-db.ts). */
type StandInColumns = {
  wording: string | null
  written: string | null
  filledIn: string | null
}

type StoredIntent = StandInColumns & {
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
  eventStart: string | null
}

function stored(db: DatabaseSync, id: string): StoredIntent | undefined {
  const row = db
    .prepare(
      "SELECT id, kind, payload_hash, tier, state, origin, task_id, context_pack_id, document_ids_json, rationale, injection_reasons_json, party, wording, written, filled_in, event_start FROM intents WHERE id = ?"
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
    wording: optionalText(row["wording"]),
    written: optionalText(row["written"]),
    filledIn: optionalText(row["filled_in"]),
    eventStart: optionalText(row["event_start"]),
  }
}

/** What an intent made from another one keeps, since the same party wrote the words of both. */
const standInsOf = ({
  wording,
  written,
  filledIn,
}: StoredIntent): StandInColumns => ({ wording, written, filledIn })

/** What the intent stored under `id` holds; undefined when there is none or its text was altered. */
export function storedPayload(
  db: DatabaseSync,
  id: string
): Intent | undefined {
  const row = db
    .prepare("SELECT payload_json, payload_hash FROM intents WHERE id = ?")
    .get(id)
  return row === undefined ? undefined : intactIntent(row)
}

/**
 * The recipients of a stored intent whom its proposer named only by a stand-in; undefined for one
 * with no stand-in in it at all.
 */
export function unseenIn(
  db: DatabaseSync,
  id: string
): ReadonlySet<string> | undefined {
  const row = db
    .prepare("SELECT written FROM intents WHERE id = ? AND wording IS NOT NULL")
    .get(id)
  const written = row?.["written"]
  return typeof written === "string"
    ? onlyByStandIn(writtenTexts(written))
    : undefined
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
  if (
    result.value.kind === "things.add_todo" &&
    todoWords(result.value.args).title === ""
  )
    return { ok: false, errors: ["$.args.title: a to-do needs a title"] }
  const encoded = encodedHeader(result.value)
  if (encoded !== undefined)
    return {
      ok: false,
      errors: [
        `$.args.${encoded}: holds an encoded word, which a mail app shows as something else`,
      ],
    }
  const recipients = recipientErrors(result.value)
  if (recipients.length > 0) return { ok: false, errors: recipients }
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

/**
 * What an `email.sort` must be besides its schema. It names its messages by the hash of a list, so
 * the list is here and says the same. Only core's own button proposes one: nothing a model or a
 * remote assistant asks for, nothing that began with a task, and nothing from flagged material.
 */
function sortAsListed(
  db: DatabaseSync,
  input: ProposeInput,
  checked: Checked
): Checked {
  if (!checked.ok || checked.intent.kind !== "email.sort") return checked
  const problem =
    (input.party ?? EIDO) !== EIDO ||
    input.origin !== "reactive" ||
    input.contextPackId !== undefined ||
    input.injection !== undefined
      ? "$.kind: only the owner can ask for this"
      : sortProblem(db, checked.intent)
  return problem === undefined ? checked : { ok: false, errors: [problem] }
}

/**
 * Lets the older waiting batches of a connector go when a new one takes their place: the owner chose
 * again what to clear. Each names a list of up to 5 MiB, so one waits per connector and no more. Not
 * held back after its card was opened, as in settled.ts, since the owner has a new card.
 */
function replaceSort(
  db: DatabaseSync,
  { intent }: Extract<Checked, { ok: true }>,
  id: string
): void {
  if (intent.kind !== "email.sort") return
  const older = db
    .prepare(
      `SELECT id FROM intents WHERE kind = 'email.sort' AND state = 'pending' AND id <> ?
         AND CASE WHEN json_valid(payload_json)
                  THEN json_extract(payload_json, '$.connector') END = ?`
    )
    .all(id, intent.connector)
  for (const row of older)
    decidePending(db, String(row["id"]), "rejected", "system", {
      reason: "sort_replaced" satisfies SettledReason,
    })
}

type NewIntent = StandInColumns & {
  /** Omitted, the gate makes one. */
  id?: string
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
  eventStart: string | null
}

function insert(db: DatabaseSync, intent: NewIntent): string {
  const id = intent.id ?? randomUUID()
  db.prepare(
    `INSERT INTO intents (id, kind, payload_json, payload_hash, tier, state, origin, edited_from, task_id, context_pack_id, document_ids_json, rationale, injection_reasons_json, party, wording, written, filled_in, event_start, reason, created_at)
     VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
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
    intent.wording,
    intent.written,
    intent.filledIn,
    intent.eventStart,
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

// The reason on the first history entry of an intent that waits for the owner whatever the rules
// say: it was said aloud, or whoever proposed it asked for that.
const SPOKEN = "spoken"
const WAITS = "waits"

/** Whether this intent, or the one the owner edited it from, was proposed as one that always waits. */
function alwaysWaits(db: DatabaseSync, intentId: string): boolean {
  return (
    db
      .prepare(
        `WITH RECURSIVE line(id) AS (
           SELECT ? UNION SELECT i.edited_from FROM intents i JOIN line ON i.id = line.id
           WHERE i.edited_from IS NOT NULL)
         SELECT 1 FROM intent_events e JOIN line ON e.intent_id = line.id
         WHERE e.from_state IS NULL AND e.reason IN (?, ?)`
      )
      .get(intentId, SPOKEN, WAITS) !== undefined
  )
}

/** The reason on the last step of an intent's history, or null. */
export function lastReason(db: DatabaseSync, intentId: string): string | null {
  return optionalText(
    db
      .prepare(
        "SELECT reason FROM intent_events WHERE intent_id = ? ORDER BY audit_seq DESC LIMIT 1"
      )
      .get(intentId)?.["reason"]
  )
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

/** The lapsed intent that this one, or the one it is an edit of, puts up again. */
function lapsedBehind(db: DatabaseSync, intentId: string): string | undefined {
  const row = db
    .prepare(
      `WITH RECURSIVE made (id, renewed, back) AS (
         SELECT ?, 0, 0 UNION ALL
         SELECT i.edited_from, e.reason = '${RENEWED}', m.back + 1
         FROM made m JOIN intents i ON i.id = m.id
           JOIN intent_events e ON e.intent_id = i.id AND e.from_state IS NULL
         WHERE i.edited_from IS NOT NULL)
       SELECT id FROM made WHERE renewed = 1 ORDER BY back LIMIT 1`
    )
    .get(intentId)
  return row === undefined ? undefined : String(row["id"])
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

/** Why one put up again ended when the same change was asked for again. */
export const AGAIN_REASON = "already_again"

/** The reasons only the owner is told (`remoteIntentStatus`). */
const UNTOLD_REASONS: readonly (string | null)[] = [
  NOT_KEPT_REASON,
  CLOSED_REASON,
  AGAIN_REASON,
  ALTERED_DISCARDED,
]

/** The one reason of a text that its proposer is told: whether it went is not known. */
const UNKNOWN_OUTCOME = "outcome_unknown"

/** The audit row of a claim given up because the service was never reached: nothing was sent. */
export const CLAIM_RELEASED = "execute.released"

/** The reasons on the first history row of an intent made from another one. */
const EDITED = "edited"
export const RENEWED = "renewed"

/**
 * The intent this one became: the owner's edit of it, or what they put up again after it lapsed or
 * was altered; itself when there is none. `edited` when any step on the way was an edit.
 */
export function latestOf(
  db: DatabaseSync,
  intentId: string
): { id: string; edited: boolean } {
  const next = db.prepare(
    `SELECT i.id, EXISTS (SELECT 1 FROM intent_events e
       WHERE e.intent_id = i.id AND e.from_state IS NULL AND e.reason = '${EDITED}') AS edited
     FROM intents i WHERE i.edited_from = ?
     UNION ALL SELECT intent_id, 0 FROM altered_resends WHERE original_id = ?`
  )
  let latest = { id: intentId, edited: false }
  for (;;) {
    const row = next.get(latest.id, latest.id)
    if (row === undefined) return latest
    latest = {
      id: String(row["id"]),
      edited: latest.edited || row["edited"] === 1,
    }
  }
}

/**
 * When what an intent answers was looked at: when it was proposed or put up again. An edit does not
 * move it, since a message may have come before the edit that nobody could read then.
 */
export function answersSince(db: DatabaseSync, intentId: string): number {
  const row = db
    .prepare(
      `WITH RECURSIVE made (id) AS (
         SELECT ? UNION
         SELECT i.edited_from FROM made m JOIN intents i ON i.id = m.id
           JOIN intent_events e ON e.intent_id = i.id
         WHERE e.from_state IS NULL AND e.reason = '${EDITED}')
       SELECT MIN(i.created_at) AS since FROM intents i JOIN made m ON i.id = m.id`
    )
    .get(intentId)
  return Date.parse(String(row?.["since"]))
}

/** Whether an intent of this kind lapses when an event begins, and whether it makes that event. */
const LIFETIMES: Readonly<Record<string, Lifetime | undefined>> = KIND_LIFETIME
const hasEventTime = (kind: string): boolean =>
  LIFETIMES[kind]?.event !== undefined
const createsEvent = (kind: string): boolean =>
  kind === "calendar.create" || kind === "apple.event_create"

const DAY_MS = 86_400_000
const LAPSED_AS_IT_HAPPENED =
  "('lapsed_event_began', 'lapsed_moved_on', 'lapsed_waited')"
/** Whether the last that is noted of an intent is such a lapse, in SQL. */
const LAST_LAPSED = `EXISTS (
  SELECT 1 FROM intent_events e WHERE e.intent_id = intents.id AND e.reason IN ${LAPSED_AS_IT_HAPPENED}
    AND e.audit_seq = (SELECT MAX(audit_seq) FROM intent_events WHERE intent_id = intents.id))`

/**
 * What a party that is not shown when things happen is told of an intent that lapsed as something
 * did: that it stands as it did before, until the most days its kind may wait are over, and only then
 * that it lapsed. Its end would tell the time otherwise, and so would one that depends in any way on
 * the event. Undefined for one that did not lapse so, and, with `own`, for one whose time the party
 * gave itself.
 */
function lapseUntold(
  db: DatabaseSync,
  intentId: string,
  own = false
): { state: IntentState; until: number; reason: GateLapseReason } | undefined {
  const row = db
    .prepare(
      `SELECT i.kind, i.created_at, i.tier, e.from_state, e.reason
       FROM intents i JOIN intent_events e ON e.intent_id = i.id
       WHERE i.id = ? AND e.reason IN ${LAPSED_AS_IT_HAPPENED}
         AND e.audit_seq = (SELECT MAX(audit_seq) FROM intent_events WHERE intent_id = i.id)`
    )
    .get(intentId)
  if (row === undefined) return undefined
  const lifetime = LIFETIMES[String(row["kind"])]
  if (
    lifetime === undefined ||
    (row["reason"] !== "lapsed_moved_on" && (own || !lifetime.event))
  )
    return undefined
  const state = toState(row["from_state"])
  const waited = {
    state,
    until:
      Date.parse(String(row["created_at"])) +
      (lifetime.event?.most ?? lifetime.days) * DAY_MS,
    reason: "lapsed_waited" as const,
  }
  if (state !== "approved" || row["tier"] !== "approval") return waited
  const approved = db
    .prepare(
      `SELECT MAX(a.ts) AS ts FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq
       WHERE e.intent_id = ? AND e.to_state = 'approved'`
    )
    .get(intentId)
  const until = Date.parse(String(approved?.["ts"])) + APPROVAL_LASTS_MS
  return until < waited.until
    ? { state, until, reason: "lapsed_approval_old" }
    : waited
}

/**
 * Whether a proposal names people by their stand-ins. Its party is never told when what it is about
 * happens: whether the rules show that can depend on who they are, which would say something of them.
 */
const saysStandIn = (db: DatabaseSync, id: string): boolean =>
  unseenIn(db, id) !== undefined

/** Whether a party is shown when what a step is about happens, by the rules as they are. */
const showsWhen = (db: DatabaseSync, party: string, intent: Intent): boolean =>
  stepDated(readStep(stepRules(db), party, intent), intent.kind)

/**
 * The state one that lapsed as something happened is still told to be in, to a party that is not
 * shown when. Undefined once its time is up too, and for one that did not lapse so.
 */
function stillTold(
  db: DatabaseSync,
  intentId: string,
  party: string
): IntentState | undefined {
  const intent = storedPayload(db, intentId)
  if (
    intent === undefined ||
    (!saysStandIn(db, intentId) && showsWhen(db, party, intent))
  )
    return undefined
  const untold = lapseUntold(db, intentId, gaveTime(db, intentId, intent.kind))
  return untold !== undefined && Date.now() < untold.until
    ? untold.state
    : undefined
}

/**
 * Notes on each proposal whose party was not told yet that it lapsed what now ends those that still
 * wait. Without it, the ones that go on as if nothing happened would be the ones that had lapsed.
 * What is over by now lapses first, so that this ends none of those either. `reasonFor` says why one
 * ends, or nothing.
 */
export function endUntold(
  db: DatabaseSync,
  now: number,
  reasonFor: (id: string, intent: Intent, party: string) => string | undefined
): void {
  expireAllLapsed(db, now)
  const rows = db
    .prepare(
      `SELECT id, state, payload_hash FROM intents
       WHERE state IN ('rejected', 'failed') AND ${LAST_LAPSED}`
    )
    .all()
  for (const row of rows) {
    const id = String(row["id"])
    const intent = storedPayload(db, id)
    const party = partyOf(db, id)
    if (intent === undefined) continue
    // One of eido's own is counted for others, who may not be shown its time.
    const knows = party !== EIDO
    if (knows && !saysStandIn(db, id) && showsWhen(db, party, intent)) continue
    const untold = lapseUntold(db, id, knows && gaveTime(db, id, intent.kind))
    if (untold === undefined || now >= untold.until) continue
    const reason = reasonFor(id, intent, party)
    if (reason === undefined) continue
    const state = toState(row["state"])
    record(db, {
      intentId: id,
      from: state,
      to: state,
      actor: "system",
      reason,
      action: "intent.transition",
      detailHash: transitionDetail(
        state,
        state,
        reason,
        String(row["payload_hash"])
      ),
    })
  }
}

/** What became of an intent, for whoever proposed it. */
export type RemoteStatus = {
  /** `lapsed` for one whose time was up before it ran: nothing was done. */
  state: IntentState | "lapsed"
  reason?: string
  edited?: true
  /** When it lapses if the owner does not decide, for one that waits. */
  lapsesAt?: string
}

/**
 * The state of an intent this party proposed, with a reason code; no payload, no text. An intent
 * the owner edited, or whose approved version they put up again, is followed to its replacement,
 * so an assistant does not propose again what is on its way. Undefined for an unknown intent and
 * for one someone else proposed, so the two read the same. `dated` says whether the party is shown
 * when what a step is about happens.
 *
 * Of a text that did not go it says only that, or that its time was up, and not why: that the owner
 * closed the conversation or the person, or that somebody joined it, is not the proposer's to know.
 */
export function remoteIntentStatus(
  db: DatabaseSync,
  intentId: string,
  party: string,
  now: number = Date.now(),
  dated: (intent: Intent) => boolean = () => false
): RemoteStatus | undefined {
  if (party === EIDO || partyOf(db, intentId) !== party) return undefined
  const { id, edited } = latestOf(db, intentId)
  expireLapsed(db, id, now)
  const intent = stored(db, id)
  if (intent === undefined) return undefined
  const payload = storedPayload(db, id)
  const when = payload !== undefined && !saysStandIn(db, id) && dated(payload)
  // When an event begins is told by the tools that read it, as far as the owner opened it. So of a
  // change to one, or of a time the owner chose, neither the time nor the reason is said here.
  const ownTime =
    !hasEventTime(intent.kind) || (createsEvent(intent.kind) && !edited)
  // One that answers a conversation would show by a later time that it was put up again.
  const lapse =
    intent.state === "pending" &&
    ownTime &&
    (when || LIFETIMES[intent.kind]?.conversation !== true)
      ? lapseFor(db, id)
      : undefined
  const stated = lastReason(db, id)
  const untold = lapseUntold(db, id, ownTime)
  if (untold !== undefined && !when) {
    const { state, until, reason } = untold
    return {
      ...(now < until
        ? { state }
        : { state: "lapsed", ...(ownTime ? { reason } : {}) }),
      ...(edited ? { edited: true as const } : {}),
    }
  }
  // Left out: what Things or Reminders holds and how long it is, what the owner closed, that another
  // party may have asked for the same, and that the owner discarded what was altered. A proposal the
  // gate let go so reads as one they turned down, and one they had said yes to and closed before it
  // ran as one that did not work.
  const reason =
    intent.kind === "messages.send" &&
    stated !== UNKNOWN_OUTCOME &&
    !isLapseReason(stated)
      ? null
      : stated === CLOSED_REASON && intent.state === "failed"
        ? FAILED_REASON
        : isSettledReason(stated) ||
            UNTOLD_REASONS.includes(stated) ||
            (isLapseReason(stated) && !ownTime) ||
            // What eido filled in may be what could not be written: that says something about who it is.
            (intent.wording !== null && stated === NOT_AS_WRITTEN_REASON)
          ? null
          : stated
  return {
    state: isLapseReason(stated) ? "lapsed" : intent.state,
    // Only a code leaves the gate: anything that is not one is dropped.
    ...(reason !== null && /^[a-z0-9_]{1,64}$/.test(reason) ? { reason } : {}),
    ...(edited ? { edited: true as const } : {}),
    ...(lapse === undefined
      ? {}
      : { lapsesAt: new Date(lapse.at).toISOString() }),
  }
}

/**
 * What makes a proposal the same as another. How eido counts an email's domains and how much of the
 * replies is heard are the owner's answers and not part of what was proposed, so a changed answer
 * makes no second email of it. Nor does a changed Contacts name make a second text.
 */
function proposalHash(intent: Intent): string {
  if (intent.kind === "messages.send") {
    const { conversation, to, service, text } = intent.args
    return payloadHash({ ...intent, args: { conversation, to, service, text } })
  }
  if (intent.kind !== "email.send") return payloadHash(intent)
  const { kind, connector, from, sensitivity, answers, args } = intent
  return payloadHash({
    kind,
    ...(connector === undefined ? {} : { connector }),
    ...(from === undefined ? {} : { from }),
    ...(sensitivity === undefined ? {} : { sensitivity }),
    ...(answers === undefined ? {} : { answers }),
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

/** The intent this one came from, by the owner's edits and what they put up again, and whether any was an edit. */
function chainOf(
  db: DatabaseSync,
  intentId: string
): { first: string; edited: boolean } {
  const row = db
    .prepare(
      `WITH RECURSIVE before (id, edited_from) AS (
         SELECT id, edited_from FROM intents WHERE id = ?
         UNION SELECT i.id, i.edited_from FROM before b
           LEFT JOIN altered_resends r ON r.intent_id = b.id
           JOIN intents i ON i.id = COALESCE(b.edited_from, r.original_id))
       SELECT (SELECT id FROM before WHERE edited_from IS NULL
           AND id NOT IN (SELECT intent_id FROM altered_resends)) AS first,
         EXISTS (SELECT 1 FROM before b JOIN intent_events e ON e.intent_id = b.id
           WHERE e.from_state IS NULL AND e.reason = '${EDITED}') AS edited`
    )
    .get(intentId)
  return {
    first: String(row?.["first"] ?? intentId),
    edited: row?.["edited"] === 1,
  }
}

/** Whether the party gave the event its time itself: it made the event, and the owner changed nothing. */
const gaveTime = (db: DatabaseSync, intentId: string, kind: string): boolean =>
  createsEvent(kind) && !chainOf(db, intentId).edited

/**
 * Whether what the party first proposed, before any edit of the owner's, is this same proposal. An
 * edit holds the owner's words, and nobody is told them, not even that a guess at them was right.
 */
function firstAlike(
  db: DatabaseSync,
  intentId: string,
  same: (row: Record<string, unknown>) => boolean
): boolean {
  // What was altered holds other words since. The one put up again in its place has those approved.
  const first = db
    .prepare(
      `WITH RECURSIVE again (id) AS (
         SELECT ? UNION SELECT r.intent_id FROM again a JOIN altered_resends r ON r.original_id = a.id)
       SELECT i.payload_json FROM again a JOIN intents i ON i.id = a.id
       WHERE NOT EXISTS (SELECT 1 FROM altered_resends r WHERE r.original_id = a.id)`
    )
    .get(chainOf(db, intentId).first)
  return first !== undefined && same(first)
}

/** Whether nobody edited it or put it up again, in SQL. */
const BECAME_NO_OTHER =
  "NOT EXISTS (SELECT 1 FROM intents n WHERE n.edited_from = intents.id)"
/** Those that ended as something happened and became no other, which some parties are told still wait. */
const ENDED_AS_IT_HAPPENED = `state = 'rejected' AND ${LAST_LAPSED} AND ${BECAME_NO_OTHER}`

/** What this party may have waiting of one kind, oldest first, with what it holds: see `stillWaits`. */
const waitingOf = (
  db: DatabaseSync,
  kind: Intent["kind"],
  party: string
): Record<string, unknown>[] =>
  db
    .prepare(
      `SELECT id, state, payload_json, document_ids_json, wording FROM intents
       WHERE kind = ? AND (state = 'pending' OR (${ENDED_AS_IT_HAPPENED})) ORDER BY rowid ASC`
    )
    .all(kind)
    .filter((row) => partyOf(db, String(row["id"])) === party)

/**
 * Whether one of them waits, as far as its party is told. One whose time is up is let go here, so
 * asking again makes a new one. Unless that would tell the party when something happened.
 */
function stillWaits(
  db: DatabaseSync,
  row: Record<string, unknown>,
  party: string
): boolean {
  const id = String(row["id"])
  expireLapsed(db, id, Date.now())
  return (
    stored(db, id)?.state === "pending" ||
    stillTold(db, id, party) !== undefined
  )
}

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
  input: Pick<
    ProposeInput,
    "party" | "origin" | "injection" | "waits" | "spoken" | "wording"
  >,
  intent: Intent,
  edited?: string
): EmailSays {
  const party = input.party ?? EIDO
  if (intent.kind !== "email.send" || party === EIDO) return { warnings: [] }
  const access = { ...stepRules(db), party }
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString()
  const byStandIn = input.wording !== undefined
  const decided = decidedBefore(db, intent, {
    ...(edited === undefined ? {} : { edited }),
    byStandIn,
  })
  // A reply that tried to steer the party warns of whatever it writes next, however it is held.
  if (readSteeringSince(db, party, dayAgo)) decided.push("steered")
  const verdict = (): EmailVerdict | undefined => {
    if (
      input.waits === true ||
      input.spoken === true ||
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
    // Hearing replies opens something, so it is signed, unless the rules give as much already.
    if (!rulesGive(access, party, intent))
      return { go: false, hold: "hears_replies" }
    return emailsLetGoSince(db, dayAgo) >= EMAILS_UNASKED_PER_DAY
      ? { go: false, hold: "daily_limit" }
      : judged
  }
  return {
    verdict: verdict(),
    warnings: emailWarnings(db, access, intent, decided, byStandIn),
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

/**
 * What an email asks to hear of its replies, and which conversation it goes on with, is the gate's to
 * write, for a connector's email alone: nobody else can word what the owner's passkey opens.
 */
function repliesAsAsked(input: ProposeInput, checked: Checked): Checked {
  if (!checked.ok || checked.intent.kind !== "email.send") return checked
  const { replies, answers } = checked.intent
  return (input.party ?? EIDO) !== EIDO ||
    (replies === undefined && answers === undefined)
    ? checked
    : { ok: false, errors: ["$: only the gate sets replies and answers"] }
}

/**
 * What is wrong with what an edited email says of its replies. The owner changes how much is heard
 * and what is hidden from it, down to nothing. An edit asks for nothing the proposal did not ask, and
 * moves the email to no other conversation.
 */
function editedReplies(
  edited: Intent,
  original: Intent | undefined
): string | undefined {
  if (edited.kind !== "email.send") return undefined
  const was = original?.kind === "email.send" ? original : undefined
  if (payloadHash(edited.answers ?? null) !== payloadHash(was?.answers ?? null))
    return "the conversation it answers cannot change"
  if (edited.replies === undefined || was?.replies === undefined)
    return edited.replies === undefined && was?.replies === undefined
      ? undefined
      : "whether it asks to hear the replies cannot change"
  return edited.replies.days === REPLIES_DAYS
    ? undefined
    : `replies are heard for ${String(REPLIES_DAYS)} days`
}

/** When the event an edit or a cancellation names begins now, as far as the gate's record says. */
function eventStartOf(policy: Policy, intent: Intent): string | null {
  return intent.kind === "calendar.edit" || intent.kind === "calendar.delete"
    ? (policy.storedStart?.(intent.args.eventUid) ?? null)
    : null
}

/** What a request key that came back finds: its proposal, or the one it became. */
function repeatOf(
  db: DatabaseSync,
  { party = EIDO, requestKey }: ProposeInput
): Extract<ProposeResult, { ok: true } | { code: "key_reused" }> | undefined {
  if (requestKey === undefined) return undefined
  const found = findRequestKey(db, party, requestKey)
  if (found === undefined) return undefined
  const latest = found === "other" ? undefined : latestOf(db, found.intentId).id
  if (latest !== undefined) expireLapsed(db, latest, Date.now())
  const now = latest === undefined ? undefined : stored(db, latest)
  return now === undefined
    ? {
        ok: false,
        code: "key_reused",
        errors: ["this request key already names a different proposal"],
      }
    : {
        ok: true,
        repeated: true,
        intentId: now.id,
        tier: now.tier,
        state: now.state,
        payloadHash: now.payloadHash,
      }
}

/** The proposal as it would be stored: validated, flagged, and bound to its connector. */
function readProposal(db: DatabaseSync, input: ProposeInput): Checked {
  const rawIntent = input.intent
  const intentToValidate =
    input.sensitivity === "sensitive" &&
    isRecord(rawIntent) &&
    !("sensitivity" in rawIntent)
      ? { ...rawIntent, sensitivity: "sensitive" }
      : rawIntent
  const validated: Checked =
    input.id !== undefined && stored(db, input.id) !== undefined
      ? { ok: false, errors: ["$.id: already names an intent"] }
      : sortAsListed(
          db,
          input,
          withRecipientName(
            domainsAsCounted(
              db,
              input,
              repliesAsAsked(input, check(withoutEmptyLists(intentToValidate)))
            ),
            input.messages?.refusal === undefined
              ? input.messages?.name
              : undefined
          )
        )
  return validated.ok ? bindConnector(db, validated) : validated
}

/**
 * The tier the rules and guards give a proposal, and that raised for where it came from: one that
 * nobody asked for, that read flagged material or that has to wait is never `auto`.
 */
function tiersOf(
  db: DatabaseSync,
  policy: Policy,
  input: ProposeInput,
  intent: Intent
): { base: TierDecision; escalated: TierDecision; secretDraft: boolean } {
  const tiered = intentTier(
    db,
    policy,
    intent,
    input.party ?? EIDO,
    onlyByStandIn(input.written ?? [])
  )
  const base: TierDecision =
    tiered.tier !== "forbidden" &&
    intent.kind === "messages.send" &&
    (input.messages === undefined || input.messages.refusal !== undefined)
      ? {
          tier: "forbidden",
          reason: input.messages?.refusal ?? "conversation_not_allowed",
        }
      : tiered
  const asked = escalateInjected(
    escalateProactive(base, input.origin),
    input.injection !== undefined ||
      input.waits === true ||
      input.spoken === true
  )
  // A draft goes to the mail provider as it is saved, so one with a password in it is read first.
  const secretDraft =
    asked.tier === "auto" &&
    intent.kind === "email.draft" &&
    givesSecret(intent.args)
  return {
    base,
    escalated: secretDraft ? { tier: "approval" } : asked,
    secretDraft,
  }
}

/**
 * What `propose` would make of one of eido's own proposals now, for a look before anything is
 * stored: the change as it would be, and its tier. It writes nothing.
 */
export function foresee(
  db: DatabaseSync,
  policy: Policy,
  input: Omit<ProposeInput, "party">
):
  | { ok: true; intent: Intent; decision: TierDecision }
  | { ok: false; errors: string[] } {
  const checked = readProposal(db, input)
  return checked.ok
    ? {
        ok: true,
        intent: checked.intent,
        decision: tiersOf(db, policy, input, checked.intent).escalated,
      }
    : checked
}

/** Validates, hashes and tiers a proposal, stores it and applies the first transition. */
export function propose(
  db: DatabaseSync,
  policy: Policy,
  input: ProposeInput
): ProposeResult {
  const repeat = repeatOf(db, input)
  if (repeat !== undefined) return repeat
  const contextPackId = input.contextPackId ?? null
  const documentIds = input.documentIds ?? []
  const checked = readProposal(db, input)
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
  const held =
    input.spoken === true ? SPOKEN : input.waits === true ? WAITS : null
  const result = atomically(db, () => {
    const { base, escalated, secretDraft } = tiersOf(
      db,
      policy,
      input,
      checked.intent
    )
    // Whoever may only look cannot fill the owner's list either: refused before anything is stored.
    if (outside && base.tier === "forbidden" && base.reason === "closed")
      return undefined
    // Only a proposal that would wait can be let go, never one that is forbidden.
    const { verdict, warnings }: EmailSays =
      escalated.tier === "approval"
        ? emailSays(db, policy, input, checked.intent)
        : { warnings: [] }
    const decision: TierDecision =
      verdict?.go === true ? { tier: "auto" } : escalated
    // The same change already waits for the owner: answer with it instead of queuing and
    // notifying again. Core asks again for an `email.sort` whose answer it lost.
    const queued =
      (outside || checked.intent.kind === "email.sort") &&
      decision.tier !== "forbidden"
        ? waitingOf(db, checked.intent.kind, party)
        : []
    const same = isSameProposal(checked.intent)
    const twin =
      input.apart === true
        ? undefined
        : queued.find(
            (row) =>
              isAbout(input.documentIds)(row) &&
              // One that names people by their stand-ins is the same only in the same words.
              row["wording"] === (input.wording ?? null) &&
              same(row) &&
              firstAlike(db, String(row["id"]), same) &&
              stillWaits(db, row, party)
          )
    // By the id the party has: another would say that the owner changed it or put it up again.
    const waiting =
      twin === undefined
        ? undefined
        : stored(db, chainOf(db, String(twin["id"])).first)
    // Counted as the party is told: a place that came free would tell that something happened.
    if (
      waiting === undefined &&
      decision.tier === "approval" &&
      input.mostWaiting !== undefined &&
      queued.filter((row) => stillWaits(db, row, party)).length >=
        input.mostWaiting
    )
      return "too_many_waiting"
    if (waiting !== undefined) {
      append(db, {
        actor: "policy",
        action: "intent.duplicate_proposal",
        target: waiting.id,
        detailHash: payloadHash({ payload_hash: checked.hash }),
      })
      if (input.requestKey !== undefined)
        bindRequestKey(db, party, input.requestKey, waiting.id)
      return {
        id: waiting.id,
        decision,
        waiting: waiting.tier,
        emailRule: undefined,
      }
    }
    const id = insert(db, {
      ...(input.id === undefined ? {} : { id: input.id }),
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
              warnings,
              input.wording !== undefined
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
      wording: input.wording ?? null,
      written:
        input.written === undefined ? null : JSON.stringify(input.written),
      filledIn:
        input.filledIn === undefined
          ? null
          : JSON.stringify(
              input.filledIn.map(({ name, address }) => ({ name, address }))
            ),
      eventStart: input.eventStart ?? eventStartOf(policy, checked.intent),
    })
    if (input.requestKey !== undefined)
      bindRequestKey(db, party, input.requestKey, id)
    record(db, {
      intentId: id,
      from: null,
      to: "proposed",
      actor: "data-plane",
      reason: held,
      action: "intent.proposed",
      detailHash: payloadHash({
        from: null,
        to: "proposed",
        reason: held,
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
    if (decision.tier === "approval") replaceSort(db, checked, id)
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
 * that would send it twice. One that the party is told is on its way counts too: a new proposal would
 * say that it ended. `wording` as in `ProposeInput`.
 */
export function recentRemoteTwin(
  db: DatabaseSync,
  intent: Intent,
  party: string,
  after: string,
  {
    documentIds,
    wording,
  }: { documentIds?: readonly string[]; wording?: string | undefined } = {}
): { id: string; state: IntentState } | undefined {
  const rows = db
    .prepare(
      `SELECT id, state, payload_json, document_ids_json FROM intents
       WHERE kind = ? AND wording IS ?
         AND (state = 'approved' OR (state = 'executed' AND EXISTS (
           SELECT 1 FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq
           WHERE e.intent_id = intents.id AND e.to_state = 'executed' AND a.ts > ?))
           OR (state = 'failed' AND ${LAST_LAPSED} AND ${BECAME_NO_OTHER}))
       ORDER BY rowid DESC`
    )
    .all(intent.kind, wording ?? null, after)
  const same = isSameProposal(intent)
  for (const row of rows.filter(isAbout(documentIds)).filter(same)) {
    const id = String(row["id"])
    if (partyOf(db, id) !== party || !firstAlike(db, id, same)) continue
    const ended = row["state"] === "failed"
    const state = ended ? stillTold(db, id, party) : toState(row["state"])
    if (state !== undefined) return { id, state }
  }
  return undefined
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
  const sameWords = (row: Record<string, unknown>): boolean => {
    const other = validateIntent(JSON.parse(String(row["payload_json"])))
    return (
      other.ok &&
      other.value.kind === "messages.send" &&
      readsAs(other.value.args.text) === readsAs(text)
    )
  }
  return db
    .prepare(
      `SELECT id FROM intents i
       WHERE kind = 'messages.send' AND state = 'rejected' AND document_ids_json = ?
         AND EXISTS (
           SELECT 1 FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq
           WHERE e.intent_id = i.id AND e.to_state = 'rejected'
             AND a.actor = 'approver' AND a.ts > ?)`
    )
    .all(aboutJson([item]), after)
    .map((row) => String(row["id"]))
    .some((id) => partyOf(db, id) === party && firstAlike(db, id, sameWords))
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
      decideStep(rules(), partyOf(db, intentId), intent, unseenIn(db, intentId))
        .act > 0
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
 * When an intent lapses, and why (#1476): worked out from what is stored each time it is asked, so
 * one that has waited since before lifetimes existed follows them too. Undefined for an unknown
 * intent and for one whose payload cannot be read, which nothing can run.
 */
export function lapseFor(
  db: DatabaseSync,
  intentId: string
): { at: number; reason: GateLapseReason } | undefined {
  const row = db
    .prepare(
      `SELECT i.created_at, i.event_start, i.payload_json,
         (SELECT MAX(a.ts) FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq
          WHERE e.intent_id = i.id AND i.state = 'approved' AND i.tier = 'approval'
            AND e.to_state = 'approved') AS approved_at
       FROM intents i WHERE i.id = ?`
    )
    .get(intentId)
  // One that was altered lapses as well, or it would stand there for good.
  const intent = intentIn(row?.["payload_json"])
  if (row === undefined || intent === undefined) return undefined
  const lapse = lapseOf(
    intent,
    Date.parse(String(row["created_at"])),
    optionalText(row["event_start"]) ?? undefined
  )
  const approvedAt = optionalText(row["approved_at"])
  const until =
    approvedAt === null ? NaN : Date.parse(approvedAt) + APPROVAL_LASTS_MS
  return until < lapse.at ? { at: until, reason: "lapsed_approval_old" } : lapse
}

/**
 * Whether a run of an intent has begun, in SQL. From then on it neither lapses nor is let go, however
 * long it takes. A kind of write that notes its start in another table is named here as well.
 */
const BEGUN = `(EXISTS (
  SELECT 1 FROM execution_attempts t WHERE t.intent_id = intents.id AND t.direction = 'execute')
  OR EXISTS (SELECT 1 FROM mail_sort_runs r WHERE r.intent_id = intents.id))`

/**
 * Why an intent has lapsed by `now` on its own time, or undefined while it has not, or once it has
 * begun to run.
 */
export function lapsedBy(
  db: DatabaseSync,
  intentId: string,
  now: number
): GateLapseReason | undefined {
  const lapse = lapseFor(db, intentId)
  return lapse !== undefined &&
    lapse.at <= now &&
    db
      .prepare(`SELECT 1 FROM intents WHERE id = ? AND ${BEGUN}`)
      .get(intentId) === undefined
    ? lapse.reason
    : undefined
}

/** Approved, and no run has claimed it: nothing of it was sent. A field's answer never runs. */
const NOT_BEGUN = `state = 'approved' AND kind <> 'confirm.field' AND NOT ${BEGUN}`

/** Everything that waits, for the owner's yes or, once they gave it, for a chance to run. */
export function unfinished(db: DatabaseSync): string[] {
  return db
    .prepare(
      `SELECT id FROM intents WHERE state = 'pending' OR (${NOT_BEGUN}) ORDER BY created_at, rowid`
    )
    .all()
    .map((row) => String(row["id"]))
}

/** Ends an intent that has not begun to run, whether or not the owner had approved it. */
export function letGo(
  db: DatabaseSync,
  intentId: string,
  reason: string
): boolean {
  return atomically(db, () => {
    if (
      decidePending(db, intentId, "rejected", "system", { reason }) !==
      undefined
    )
      return true
    if (
      db
        .prepare(`SELECT 1 FROM intents WHERE id = ? AND ${NOT_BEGUN}`)
        .get(intentId) === undefined
    )
      return false
    transition(db, intentId, "failed", "system", reason)
    return true
  })
}

/**
 * Whether `json` is what `id` was approved with, by the owner or by their rules: its hash is the
 * one bound into the audit row of that approval, which nobody can change unseen.
 */
export function isAsApproved(
  db: DatabaseSync,
  id: string,
  json: string,
  by: "owner" | "anyone" = "anyone"
): boolean {
  const hash = hashCanonicalString(json)
  const bound = (from: "pending" | "proposed", actor: "approver" | "policy") =>
    db
      .prepare(
        `SELECT 1 FROM intent_events e JOIN audit_log a ON a.seq = e.audit_seq
         WHERE e.intent_id = ? AND a.target = e.intent_id AND a.actor = ?
           AND a.action = 'intent.transition' AND a.detail_hash = ?`
      )
      .get(id, actor, transitionDetail(from, "approved", null, hash)) !==
    undefined
  return (
    bound("pending", "approver") ||
    (by === "anyone" && bound("proposed", "policy"))
  )
}

/**
 * Lets go of an intent whose time is up before it ran, and says why, or undefined when it still
 * waits, has begun to run, or is over. One that is no longer what was approved stays for the
 * executor, which stops it as altered (ADR 0024).
 */
export function expireLapsed(
  db: DatabaseSync,
  intentId: string,
  now: number
): GateLapseReason | undefined {
  return atomically(db, () => {
    const reason = lapsedBy(db, intentId, now)
    return reason !== undefined &&
      !alteredSinceApproval(db, intentId) &&
      letGo(db, intentId, reason)
      ? reason
      : undefined
  })
}

/** Whether what is stored of an approved intent is not what was approved. */
function alteredSinceApproval(db: DatabaseSync, intentId: string): boolean {
  const row = db
    .prepare("SELECT state, payload_json FROM intents WHERE id = ?")
    .get(intentId)
  return (
    row?.["state"] === "approved" &&
    !isAsApproved(db, intentId, String(row["payload_json"]))
  )
}

/** `expireLapsed` for everything that waits: before it is listed or counted, and every minute. */
export function expireAllLapsed(db: DatabaseSync, now: number): number {
  return unfinished(db).filter((id) => expireLapsed(db, id, now) !== undefined)
    .length
}

/** Why an intent ended without running because it had lapsed, and when; undefined for any other. */
export function lapsedIntent(
  db: DatabaseSync,
  intentId: string
): { reason: GateLapseReason; at: string } | undefined {
  const row = db
    .prepare(
      `SELECT e.reason, a.ts FROM intents i
       JOIN intent_events e ON e.intent_id = i.id
       JOIN audit_log a ON a.seq = e.audit_seq
       WHERE i.id = ? AND i.state IN ('rejected', 'failed')
       ORDER BY e.audit_seq DESC LIMIT 1`
    )
    .get(intentId)
  const reason = row?.["reason"]
  return isLapseReason(reason) ? { reason, at: String(row?.["ts"]) } : undefined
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
    if (
      closed !== undefined &&
      decideStep(closed, party, intent, unseenIn(db, id)).act > 0
    )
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
  // As `expireClosed` does, for those that lapsed and are still said to wait.
  endUntold(db, Date.now(), (id, intent, party) => {
    if (stored(db, id)?.state !== "rejected") return undefined
    requireControlState(db)
    return decideStep(rules(), party, intent, unseenIn(db, id)).act > 0
      ? undefined
      : CLOSED_REASON
  })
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
  const reasonFor = (intent: Intent) => {
    const decision = kindTier(
      db,
      policy,
      intent.kind,
      "connector" in intent ? intent.connector : undefined
    )
    return decision.tier === "forbidden" && decision.reason === "no_writer"
      ? decision.reason
      : undefined
  }
  endUntold(db, Date.now(), (id, intent) =>
    stored(db, id)?.state === "rejected" ? reasonFor(intent) : undefined
  )
  const rows = db
    .prepare(
      "SELECT id, payload_json, payload_hash FROM intents WHERE state = 'pending'"
    )
    .all()
  for (const row of rows) {
    const intent = intactIntent(row)
    if (intent === undefined) continue
    const reason = reasonFor(intent)
    if (reason !== undefined)
      decidePending(db, String(row["id"]), "rejected", "system", { reason })
  }
}

/** What says that a stored proposal named people by their stand-ins: such a one always waits. */
const byStandIn = ({
  wording,
}: StoredIntent): Pick<ProposeInput, "wording" | "waits"> =>
  wording === null ? {} : { wording, waits: true }

/**
 * The note on a card whose words take the place of earlier ones. What the gate said of a remote
 * assistant's email or text, or of a draft, is said again of the words as they are now, so a warning goes
 * only once it no longer holds. `said` is the note there was, and `edited` the card it replaces.
 */
function noteAgain(
  db: DatabaseSync,
  policy: Policy,
  input: Pick<ProposeInput, "origin" | "injection" | "waits" | "wording"> & {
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
    warnings,
    input.wording !== undefined
  )
}

/** `noteAgain` on the card that takes the place of `original`: an edit of it, or it put up again. */
function noteInstead(
  db: DatabaseSync,
  policy: Policy,
  original: StoredIntent,
  intent: Intent,
  party: string
): string | null {
  const injection = injectionOf(original.injectionJson)
  return noteAgain(
    db,
    policy,
    {
      party,
      origin: original.origin,
      ...(injection === null ? {} : { injection }),
      ...byStandIn(original),
      ...(alwaysWaits(db, original.id) ? { waits: true } : {}),
    },
    intent,
    original.rationale,
    original.id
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
  // The owner changes the groups where they are made; that proposes a new list.
  if (checked.intent.kind === "email.sort")
    return refuse("forbidden", ["not_editable"])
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
      ? (domainsProblem(checked.intent, before) ??
        editedReplies(checked.intent, before))
      : undefined
  if (problem !== undefined) return refuse("invalid_payload", [problem])
  const party = partyOf(db, originalId)
  // What a connector proposed and the owner is reading keeps waiting for them, whatever the rules
  // would let run. So does what waits though the rules would let it run as it is, and a draft: it
  // may wait for what it holds, which the edit can take out.
  const held = storedPayload(db, originalId)
  const waits =
    original.kind === "email.draft" ||
    alwaysWaits(db, originalId) ||
    (held !== undefined && intentTier(db, policy, held, party).tier === "auto")
  const decision = escalateInjected(
    escalateProactive(
      intentTier(db, policy, checked.intent, party, unseenIn(db, originalId)),
      original.origin
    ),
    original.injectionJson !== null || party !== EIDO || waits
  )
  if (decision.tier === "forbidden") {
    return refuse("forbidden", [decision.reason])
  }
  if (decision.tier !== original.tier) return refuse("tier_changed")
  const id = atomically(db, () => {
    const rationale = noteInstead(db, policy, original, checked.intent, party)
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
      ...standInsOf(original),
      eventStart: original.eventStart,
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

export type RenewResult =
  /** `created` false: this one was put up again before, and waits. */
  | { ok: true; intentId: string; created: boolean }
  | {
      ok: false
      code:
        | "not_found"
        | "not_lapsed"
        | "already_decided"
        | typeof AGAIN_REASON
        | "began"
        | "over"
        | "restored"
        | "invalid_payload"
        | "forbidden"
    }

/**
 * Whether an intent ended before the database was put back from a backup. The backup does not know
 * what was done after it was made: this change may have been put up again then, and have run.
 */
export function endedBeforeRestore(
  db: DatabaseSync,
  intentId: string
): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM audit_log WHERE action = '${RESTORED_ACTION}' AND seq >
           (SELECT MAX(audit_seq) FROM intent_events WHERE intent_id = ?)`
      )
      .get(intentId) !== undefined
  )
}

/** The intent an intent that lapsed can be put up again as, when it can. */
export function renewable(
  db: DatabaseSync,
  intentId: string,
  now: number
):
  | { ok: true; intent: Intent }
  | Extract<RenewResult, { ok: false; code: string }> {
  const refuse = (code: Extract<RenewResult, { ok: false }>["code"]) => ({
    ok: false as const,
    code,
  })
  const original = stored(db, intentId)
  if (original === undefined) return refuse("not_found")
  const lapsed = lapsedIntent(db, intentId)
  if (lapsed === undefined) return refuse("not_lapsed")
  if (endedBeforeRestore(db, intentId)) return refuse("restored")
  // The event may have begun since it lapsed for another reason.
  const lapse = lapseFor(db, intentId)
  if (
    lapsed.reason === "lapsed_event_began" ||
    (lapse?.reason === "lapsed_event_began" && lapse.at <= now)
  )
    return refuse("began")
  const proposed = proposedBehind(db, intentId)
  if (
    isFinalLapse(lapsed.reason) ||
    (proposed !== undefined && outdated(db, proposed) !== undefined)
  )
    return refuse("over")
  const intent = storedPayload(db, intentId)
  if (
    intent === undefined ||
    // It names its messages by a list that may be gone, and the inbox has moved on: the owner
    // chooses again there, which makes a new one.
    intent.kind === "email.sort" ||
    (lapsed.reason === "lapsed_approval_old" &&
      !isAsApproved(db, intentId, canonicalize(intent)))
  )
    return refuse("invalid_payload")
  // One already put up again is not a second one: `renewIntent` answers with it.
  return latestOf(db, intentId).id === intentId &&
    proposedAgain(db, intentId, canonicalize(intent))
    ? refuse(AGAIN_REASON)
    : { ok: true, intent }
}

/**
 * Puts a change that lapsed up again, as it was, at the owner's word: a new intent that waits for
 * them like any other, whatever the kind's tier. Policy runs on it as it stands now, and an email
 * says what its domains count as now: an old card must not undo what the owner has signed since. It is linked
 * as an edit is, so whoever proposed it finds what became of it under the id and the request key
 * they have. Asked twice, it answers with the one that waits.
 */
export function renewIntent(
  db: DatabaseSync,
  policy: Policy,
  originalId: string,
  now: number,
  messagesRefusal?: MessagesSendRefusalCode
): RenewResult {
  return atomically(db, () => {
    const original = stored(db, originalId)
    const renewed = renewable(db, originalId, now)
    if (original === undefined || !renewed.ok)
      return renewed.ok ? { ok: false, code: "not_found" } : renewed
    const { id: latest } = latestOf(db, originalId)
    if (latest !== originalId)
      return stored(db, latest)?.state === "pending"
        ? { ok: true, intentId: latest, created: false }
        : { ok: false, code: "already_decided" }
    const checked = check(
      renewed.intent.kind === "email.send" &&
        renewed.intent.recipientDomains !== undefined
        ? {
            ...renewed.intent,
            recipientDomains: recipientDomains(db, renewed.intent.args),
          }
        : renewed.intent
    )
    if (!checked.ok) return { ok: false, code: "invalid_payload" }
    const party = partyOf(db, originalId)
    if (
      messagesRefusal !== undefined ||
      intentTier(db, policy, checked.intent, party, unseenIn(db, originalId))
        .tier === "forbidden"
    )
      return { ok: false, code: "forbidden" }
    const id = insert(db, {
      checked,
      tier: "approval",
      origin: original.origin,
      taskId: original.taskId,
      contextPackId: original.contextPackId,
      documentIdsJson: original.documentIdsJson,
      rationale: noteInstead(db, policy, original, checked.intent, party),
      injectionJson: original.injectionJson,
      editedFrom: originalId,
      party: original.party,
      ...standInsOf(original),
      eventStart: original.eventStart,
    })
    record(db, {
      intentId: id,
      from: null,
      to: "proposed",
      actor: "approver",
      reason: RENEWED,
      action: "intent.proposed",
      detailHash: payloadHash({
        from: null,
        to: "proposed",
        reason: RENEWED,
        payload_hash: checked.hash,
        renewed_from: originalId,
      }),
    })
    applyTier(db, id, { tier: "approval" })
    return { ok: true, intentId: id, created: true }
  })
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
 * `originalId` was stopped or lapsed: someone asked again, and doing it once more would do it twice. A failed one counts
 * once its write was claimed, unless the owner said that it did not happen. It is compared by what
 * was approved too, since a write can fail because its row was altered while the call was out.
 * `exceptId` is the resend that is being checked.
 *
 * For what a connector proposed only the same words count, when people were named by their stand-ins
 * on either side: it sees what became of its proposal, and that would confirm whom it guessed. With
 * `inOtherWords` it is those that differ in this, which is for the owner alone (`AGAIN_NOTE`).
 */
export function proposedAgain(
  db: DatabaseSync,
  originalId: string,
  signedJson: string,
  {
    exceptId,
    inOtherWords = false,
  }: { exceptId?: string; inOtherWords?: boolean } = {}
): boolean {
  // Nobody outside the Mac sees what became of eido's own, so there any words count.
  const own = partyOf(db, originalId) === EIDO
  const checked = check(JSON.parse(signedJson))
  if (!checked.ok || (own && inOtherWords)) return false
  const same = holdsSame(checked.intent)
  return db
    .prepare(
      `SELECT i.payload_json, i.payload_hash, s.payload_json AS approved_json
       FROM intents i LEFT JOIN approved_payloads s ON s.intent_id = i.id
       WHERE i.kind = ? AND i.id IS NOT ?
         AND i.id <> ?
         AND (? OR (i.wording IS (SELECT o.wording FROM intents o WHERE o.id = ?)) = ?)
         AND (i.rowid > (SELECT rowid FROM intents WHERE id = ?)
           OR i.state IN ('proposed', 'pending', 'approved')
           OR EXISTS (SELECT 1 FROM intent_events y
                      WHERE y.intent_id = i.id AND y.to_state IN ('approved', 'executed')
                        AND y.audit_seq > (SELECT MIN(audit_seq) FROM intent_events
                                           WHERE intent_id = ? AND to_state IN ('failed', 'rejected'))))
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
      own ? 1 : 0,
      originalId,
      inOtherWords ? 0 : 1,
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
 * Whether an intent puts a change up again, altered or lapsed, that was asked for again meanwhile:
 * checked when it is approved and before it runs, since days may lie between. `inOtherWords` as in
 * `proposedAgain`.
 */
export function askedAgain(
  db: DatabaseSync,
  intentId: string,
  inOtherWords = false
): boolean {
  const original = alteredBehind(db, intentId) ?? lapsedBehind(db, intentId)
  const row = db
    .prepare("SELECT payload_json, payload_hash FROM intents WHERE id = ?")
    .get(intentId)
  const own = row?.["payload_json"]
  // One that was altered is not approved and does not run, whatever was asked for since.
  return (
    original !== undefined &&
    isIntact(own, row?.["payload_hash"]) &&
    proposedAgain(db, original, own, { exceptId: intentId, inOtherWords })
  )
}

/**
 * Lets go of a waiting one that was put up again when the same change was asked for again, and says whether it did:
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
 * since they may have been altered too; its injection warning is kept, and what it holds of
 * stand-ins, without which the party would read the people in it. The gate says again itself what
 * warns about the words that were approved. The caller holds the transaction and has checked
 * `signedJson` against the signature.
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
    !readable(() => injectionOf(original.injectionJson)) ||
    !readable(() => standInWarnings(db, originalId)) ||
    // The list of messages it names may be gone since: nobody could see whose mail it is.
    (checked.intent.kind === "email.sort" &&
      sortProblem(db, checked.intent) !== undefined)
  )
    return { ok: false, code: "invalid_payload" }
  const party = partyOf(db, originalId)
  if (
    messagesRefusal !== undefined ||
    intentTier(db, policy, checked.intent, party, unseenIn(db, originalId))
      .tier === "forbidden"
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
      {
        party,
        origin: original.origin,
        waits: true,
        ...byStandIn(original),
      },
      checked.intent,
      null
    ),
    injectionJson: original.injectionJson,
    editedFrom: null,
    party: original.party,
    ...standInsOf(original),
    eventStart: original.eventStart,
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
  replaceSort(db, checked, id)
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

/**
 * What waits, counted by kind, and since when, as far as `told` allows for each step. It hears whom
 * the proposer named only by a stand-in too. One that ended as something happened counts on where
 * the time of that is hidden, as `proposal_status` says it.
 */
export function pendingByKind(
  db: DatabaseSync,
  now: number,
  party: string,
  told: (
    intent: Intent,
    proposer: string,
    unseen: ReadonlySet<string> | undefined
  ) => StepTold
): { kind: string; count: number; oldestAt: string | null }[] {
  const found = new Map<string, { count: number; oldestAt: string | null }>()
  for (const row of db
    .prepare(
      `SELECT id, state, created_at FROM intents
       WHERE state = 'pending' OR (${ENDED_AS_IT_HAPPENED}) ORDER BY created_at`
    )
    .all()) {
    const id = String(row["id"])
    const intent = storedPayload(db, id)
    if (intent === undefined) continue
    const proposer = partyOf(db, id)
    const { count, when } = told(intent, proposer, unseenIn(db, id))
    if (!count) continue
    if (row["state"] !== "pending") {
      const own = proposer === party && gaveTime(db, id, intent.kind)
      const untold = when ? undefined : lapseUntold(db, id, own)
      if (untold === undefined || now >= untold.until) continue
    }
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
  // One goes only with another, so a batch would not take the only one.
  const oneSort =
    Number(
      db
        .prepare(
          "SELECT count(*) AS n FROM intents WHERE state = 'pending' AND kind = 'email.sort'"
        )
        .get()?.["n"]
    ) < 2
  return db
    .prepare(
      "SELECT id, kind, tier, origin, created_at, edited_from, rationale, injection_reasons_json, payload_json, payload_hash, wording FROM intents WHERE state = 'pending' ORDER BY created_at DESC, rowid DESC LIMIT ?"
    )
    .all(PENDING_LISTED)
    .reverse()
    .map((row) => {
      const editedFrom = optionalText(row["edited_from"])
      // Core reads this list. What warns of a proposal with stand-ins says something about who is
      // behind them, which is for the owner's card alone.
      const rationale =
        row["wording"] === null ? optionalText(row["rationale"]) : null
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
        ...(batchEligible(row["kind"], row["injection_reasons_json"]) &&
        !(oneSort && row["kind"] === "email.sort")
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

function readable(read: () => unknown): boolean {
  try {
    read()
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

/**
 * Whether the owner's rules would have refused this proposal, had whoever made it known whom it goes
 * to. Worked out for each card, since they may have closed someone while it waited.
 */
function closedTo(db: DatabaseSync, party: string, intent: Intent): boolean {
  try {
    return decideStep(stepRules(db), party, intent).act === 0
  } catch (error) {
    // While the rules cannot be read nothing can be approved either.
    if (error instanceof ControlStateError) return false
    throw error
  }
}

/** Every text in the arguments of a step, in lower case. */
const textsIn = (value: unknown): string[] =>
  typeof value === "string"
    ? [value.toLowerCase()]
    : typeof value === "object" && value !== null
      ? Object.values(value).flatMap(textsIn)
      : []

/** What the owner reads of the stand-ins in a proposal, and nobody else (ADR 0025). */
function standInWarnings(db: DatabaseSync, id: string): string[] {
  const intent = storedPayload(db, id)
  // The owner may have taken somebody out of it since.
  const texts = intent === undefined ? [] : textsIn(intent.args)
  const isIn = (text = ""): boolean =>
    text !== "" && texts.some((one) => one.includes(text.toLowerCase()))
  const filledIn = filledInPeople(stored(db, id)?.filledIn ?? "[]").filter(
    (person) => isIn(nameInText(person)) || isIn(person.address)
  )
  const unseen = [...(unseenIn(db, id) ?? [])].filter(isIn)
  const party = partyOf(db, id)
  return [
    ...(filledIn.length === 0 ? [] : [filledInNote(party, filledIn)]),
    ...(intent !== undefined && unseen.length > 0 && closedTo(db, party, intent)
      ? [closedNote(party, unseen.length)]
      : []),
    ...(askedAgain(db, id, true) ? [AGAIN_NOTE] : []),
  ]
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
  const said = optionalText(row["rationale"])
  const party = partyOf(db, intentId)
  const standIns = standInWarnings(db, intentId)
  return {
    kind: String(row["kind"]),
    party,
    origin: toOrigin(row["origin"]),
    contextPackId: optionalText(row["context_pack_id"]),
    documentIds: documentIds(optionalText(row["document_ids_json"])),
    editedFrom: optionalText(row["edited_from"]),
    rationale:
      [said, ...standIns].filter((part) => part !== null).join(" ") || null,
    warnings: [
      ...(party === EIDO || said === null ? [] : warningsIn(said)),
      ...standIns,
    ],
    injection: injectionOf(optionalText(row["injection_reasons_json"])),
    confirm: confirmOf(db, intentId, row),
  }
}
