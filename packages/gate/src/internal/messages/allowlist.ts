import type { DatabaseSync } from "node:sqlite"
import { validateGateMessagesAllowlist } from "@eido/schemas"
import type { GateMessagesAllowlist } from "@eido/schemas"
import { append } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import { ControlStateError, withControlView } from "../control-checkpoint"
import {
  approvedControlValue,
  controlApprovalChallenge,
  prepareControlApproval,
  withControlApproval,
} from "../control-approvals"
import type { ControlAuthorization } from "../control-approvals"

// The owner-signed list of Messages conversations the gate may read (ADR 0014, decision 5).
// Every change is one signed policy.set ceremony on this target, stored and re-verified the way
// the file roots and inference routes are: an unsigned, replayed, tampered or superseded list is
// never served.

export const MESSAGES_CONVERSATIONS_TARGET = "messages-conversations"
const ACTION = "messages.conversations.changed"

/** An allowlist the gate refuses to prepare or store. The message is safe to show the owner. */
export class MessagesAllowlistInvalid extends Error {
  constructor(message: string) {
    super(message)
    this.name = "MessagesAllowlistInvalid"
  }
}

/** A stored allowlist that no longer matches its signed approval, so it is not served. */
export class MessagesAllowlistUnverified extends Error {
  constructor() {
    super("the stored Messages allowlist does not match its signed approval")
    this.name = "MessagesAllowlistUnverified"
  }
}

/** Parses an allowlist: the schema, then each conversation guid named once. */
export function checkedMessagesAllowlist(
  value: unknown
): GateMessagesAllowlist {
  const parsed = validateGateMessagesAllowlist(value)
  if (!parsed.ok)
    throw new MessagesAllowlistInvalid(
      `invalid Messages allowlist: ${parsed.errors.slice(0, 3).join("; ")}`
    )
  const { conversations } = parsed.value
  if (new Set(conversations).size !== conversations.length)
    throw new MessagesAllowlistInvalid(
      "invalid Messages allowlist: a conversation is listed twice"
    )
  return parsed.value
}

/**
 * Prepares the signed ceremony over exactly this list; the list is the whole replacement.
 * `known` is every conversation guid the reader reports now: a guid outside it is refused, so
 * the owner signs only conversations that exist.
 */
export function prepareMessagesAllowlist(
  db: DatabaseSync,
  value: unknown,
  known: ReadonlySet<string>
) {
  const allowlist = checkedMessagesAllowlist(value)
  if (allowlist.conversations.some((guid) => !known.has(guid)))
    throw new MessagesAllowlistInvalid(
      "invalid Messages allowlist: a conversation is not one Messages reports"
    )
  const prepared = prepareControlApproval(
    db,
    "policy.set",
    MESSAGES_CONVERSATIONS_TARGET,
    allowlist
  )
  return {
    ...prepared,
    challenge: controlApprovalChallenge(prepared),
    allowlist,
  }
}

/** Replaces the stored list only inside a verified, single-use owner approval of this exact list. */
export function setMessagesAllowlist(
  db: DatabaseSync,
  value: unknown,
  authorization?: ControlAuthorization
): void {
  const allowlist = checkedMessagesAllowlist(value)
  const hash = payloadHash(allowlist)
  withControlApproval(
    db,
    "policy.set",
    MESSAGES_CONVERSATIONS_TARGET,
    hash,
    authorization,
    (approvalRefHash, approvalId) => {
      db.prepare(
        "INSERT INTO approved_messages_conversations (singleton, payload_json, payload_hash, approval_id) VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET payload_json = excluded.payload_json, payload_hash = excluded.payload_hash, approval_id = excluded.approval_id"
      ).run(canonicalize(allowlist), hash, approvalId)
      const audit = append(db, {
        actor: "approver",
        action: ACTION,
        target: MESSAGES_CONVERSATIONS_TARGET,
        detailHash: payloadHash({ allowlistHash: hash, approvalRefHash }),
      })
      return { result: undefined, auditSeq: audit.seq }
    }
  )
}

/**
 * The approved allowlist, re-verified against its signed approval, its audit row and the chain
 * on every call. No stored list is an empty one (nothing is read). A stored list that is
 * tampered, unanchored, replaced out of ceremony or stale throws `MessagesAllowlistUnverified`,
 * and an unverified control state throws `ControlStateError`: the gate then reads nothing.
 */
export function approvedMessagesAllowlist(
  db: DatabaseSync
): GateMessagesAllowlist {
  return withControlView(db, (view) => {
    const row = db
      .prepare(
        "SELECT payload_json, payload_hash, approval_id FROM approved_messages_conversations WHERE singleton = 1"
      )
      .get()
    if (row === undefined) return { conversations: [] }
    const approvalId = String(row["approval_id"])
    try {
      if (view !== undefined && !view.approvalAnchored(approvalId))
        throw new MessagesAllowlistUnverified()
      const allowlist = checkedMessagesAllowlist(
        JSON.parse(String(row["payload_json"]))
      )
      const hash = payloadHash(allowlist)
      const latest = db
        .prepare(
          "SELECT id FROM control_approvals WHERE purpose = 'policy.set' AND target = ? AND used_at IS NOT NULL ORDER BY audit_seq DESC LIMIT 1"
        )
        .get(MESSAGES_CONVERSATIONS_TARGET)
      if (
        canonicalize(allowlist) !== row["payload_json"] ||
        hash !== row["payload_hash"] ||
        latest?.["id"] !== approvalId ||
        !approvedControlValue(
          db,
          approvalId,
          "policy.set",
          MESSAGES_CONVERSATIONS_TARGET,
          hash,
          ACTION,
          (approvalRefHash) =>
            payloadHash({ allowlistHash: hash, approvalRefHash })
        )
      )
        throw new MessagesAllowlistUnverified()
      return allowlist
    } catch (error) {
      if (error instanceof ControlStateError) throw error
      throw new MessagesAllowlistUnverified()
    }
  })
}
