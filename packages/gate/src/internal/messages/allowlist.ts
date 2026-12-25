import type { DatabaseSync } from "node:sqlite"
import { validateGateMessagesAllowlist } from "@eido/schemas"
import type { GateMessagesAllowlist } from "@eido/schemas"
import type { ControlAuthorization } from "../control-approvals"
import { OwnerTableInvalid, ownerTable } from "../owner-table"

// The owner-signed list of Messages conversations the gate may read (ADR 0017, decision 5): an
// unsigned, replayed, tampered or superseded list is never served. No stored list is an empty one,
// and nothing is read. Taking a conversation off needs no signature (ADR 0023).

export const MESSAGES_CONVERSATIONS_TARGET = "messages-conversations"

export const messagesAllowlist = ownerTable<GateMessagesAllowlist>({
  target: MESSAGES_CONVERSATIONS_TARGET,
  table: "approved_messages_conversations",
  action: "messages.conversations.changed",
  name: "Messages allowlist",
  hashName: "allowlistHash",
  validate: validateGateMessagesAllowlist,
  problem: ({ conversations }) =>
    new Set(conversations).size === conversations.length
      ? undefined
      : "a conversation is listed twice",
  narrower: (before, after) =>
    after.conversations.every((guid) => before.conversations.includes(guid)),
  empty: { conversations: [] },
})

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
  const checked = validateGateMessagesAllowlist(value)
  if (
    checked.ok &&
    checked.value.conversations.some((guid) => !known.has(guid))
  )
    throw new OwnerTableInvalid(
      "invalid Messages allowlist: a conversation is not one Messages reports"
    )
  return messagesAllowlist.prepare(db, value)
}

/** Replaces the stored list only inside a verified, single-use owner approval of this exact list. */
export function setMessagesAllowlist(
  db: DatabaseSync,
  value: unknown,
  authorization?: ControlAuthorization
): void {
  messagesAllowlist.set(db, value, authorization)
}

/** The list in force, verified on every call; throws when it does not verify, so nothing is read. */
export const approvedMessagesAllowlist = messagesAllowlist.approved
