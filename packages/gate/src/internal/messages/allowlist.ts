import type { DatabaseSync } from "node:sqlite"
import { opensNoMore, validateGateMessagesAllowlist } from "@eido/schemas"
import type { GateMessagesAllowlist } from "@eido/schemas"
import type { ControlAuthorization } from "../control-approvals"
import { OwnerTableInvalid, ownerTable } from "../owner-table"

// The owner-signed list of Messages conversations the gate may read (ADR 0017, decision 5): an
// unsigned, replayed, tampered or superseded list is never served. No stored list is an empty one,
// and nothing is read. Taking a conversation off needs no signature (ADR 0023).

export const MESSAGES_CONVERSATIONS_TARGET = "messages-conversations"

const guidsOf = (allowlist: GateMessagesAllowlist): string[] => [
  ...allowlist.conversations,
  ...(allowlist.except ?? []),
]

export const messagesAllowlist = ownerTable<GateMessagesAllowlist>({
  target: MESSAGES_CONVERSATIONS_TARGET,
  table: "approved_messages_conversations",
  action: "messages.conversations.changed",
  name: "Messages allowlist",
  hashName: "allowlistHash",
  validate: validateGateMessagesAllowlist,
  problem: (allowlist) => {
    const guids = guidsOf(allowlist)
    if (new Set(guids).size !== guids.length)
      return "a conversation is listed twice"
    return (allowlist.except ?? []).length > 0 &&
      allowlist.everyoneWrittenTo !== true
      ? "except needs everyoneWrittenTo"
      : undefined
  },
  narrower: opensNoMore,
  empty: { conversations: [] },
})

/** Every guid in the stored list; none when it does not verify, so it vouches for nothing. */
function storedGuids(db: DatabaseSync): ReadonlySet<string> {
  try {
    return new Set(guidsOf(approvedMessagesAllowlist(db)))
  } catch {
    return new Set()
  }
}

/**
 * Prepares the signed ceremony over exactly this list; the list is the whole replacement.
 * `known` is every conversation guid the reader reports now. A guid that is neither in it nor in
 * the stored list is refused, so the owner signs only conversations that exist, and one that
 * Messages no longer lists does not block a change to the rest.
 */
export function prepareMessagesAllowlist(
  db: DatabaseSync,
  value: unknown,
  known: ReadonlySet<string>
) {
  const allowlist = messagesAllowlist.checked(value)
  const stored = storedGuids(db)
  if (guidsOf(allowlist).some((guid) => !known.has(guid) && !stored.has(guid)))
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
