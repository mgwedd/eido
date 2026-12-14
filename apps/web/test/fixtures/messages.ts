// Synthetic fixtures for the Messages conversation picker. Imported by tests only; never by app
// code (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
// Numbers use the reserved 555 range and hosts are example.invalid.
import { createHash } from "node:crypto"
import type {
  GateMessagesAllowlist,
  GateMessagesAllowlistPrepared,
  GateMessagesConversations,
  MessagesConversation,
} from "@eido/schemas"
import type { PreparedAllowlist } from "@/lib/messages-conversations"

/** A Wednesday at noon, local time: the "now" the last-activity column is read against. */
const now = new Date(2026, 9, 7, 12, 0)

const at = (month: number, day: number, hour = 12, minute = 0) =>
  new Date(2026, month, day, hour, minute).toISOString()

const conversation = (
  guid: string,
  over: Partial<MessagesConversation>
): MessagesConversation => ({
  guid,
  service: "iMessage",
  style: "direct",
  displayName: null,
  participants: [],
  lastMessageAt: null,
  ...over,
})

const direct = conversation("chat-0001", {
  participants: ["+1 555 0101"],
  lastMessageAt: at(9, 7, 9, 14),
})
const groupOfThree = conversation("chat-0002", {
  style: "group",
  displayName: "Trip planning",
  participants: ["+1 555 0102", "+1 555 0103", "+1 555 0104"],
  lastMessageAt: at(9, 6),
})
const email = conversation("chat-0003", {
  participants: ["friend@example.invalid"],
  lastMessageAt: at(9, 5),
})
const sms = conversation("chat-0004", {
  service: "SMS",
  participants: ["+1 555 0105"],
  lastMessageAt: at(8, 3),
})
const smsGroup = conversation("chat-0005", {
  service: "SMS",
  style: "group",
  participants: ["+1 555 0106", "+1 555 0107"],
  lastMessageAt: new Date(2025, 2, 14, 12, 0).toISOString(),
})
const quiet = conversation("chat-0006", {
  participants: ["sample@example.invalid"],
})

/** The conversations the reader reports; the owner signed `direct` and `email`. */
const entries: GateMessagesConversations = {
  conversations: [
    { conversation: direct, approved: true },
    { conversation: groupOfThree, approved: false },
    { conversation: email, approved: true },
    { conversation: sms, approved: false },
    { conversation: smsGroup, approved: false },
    { conversation: quiet, approved: false },
  ],
}

/** The edit that waits for a signature: keep `direct`, drop `email`, add the group and `quiet`. */
const pendingDraft: GateMessagesAllowlist = {
  conversations: ["chat-0001", "chat-0002", "chat-0006"],
}

/** The signed list, written out by hand. */
const signedList: GateMessagesAllowlist = {
  conversations: ["chat-0001", "chat-0003"],
}

const NONCE = "N".repeat(43)
const CONTROL_ID = "ctl-0001"

/** RFC 8785 for this shape only, written independently of the app's canonicalize. */
const canonicalAllowlist = (list: GateMessagesAllowlist) =>
  `{"conversations":[${list.conversations.map((guid) => JSON.stringify(guid)).join(",")}]}`

/** A prepare response the gate would send for `list`, hashed with node:crypto. */
function preparedFor(
  list: GateMessagesAllowlist,
  over: Partial<GateMessagesAllowlistPrepared> = {}
): GateMessagesAllowlistPrepared {
  const id = over.id ?? CONTROL_ID
  const nonce = over.nonce ?? NONCE
  const payloadHash =
    over.payloadHash ??
    createHash("sha256").update(canonicalAllowlist(list)).digest("hex")
  const challenge =
    over.challenge ??
    createHash("sha256")
      .update(
        JSON.stringify([
          "eido.control.v1",
          "policy.set",
          "messages-conversations",
          id,
          payloadHash,
          nonce,
        ])
      )
      .digest("base64url")
  return {
    id,
    purpose: "policy.set",
    target: "messages-conversations",
    payloadHash,
    nonce,
    challenge,
    allowlist: list,
  }
}

/** The first eight bytes of a base64url challenge as grouped hex, computed with Buffer. */
function challengeHex(challenge: string): string {
  const hex = Buffer.from(challenge, "base64url").subarray(0, 8).toString("hex")
  return `${hex.slice(0, 4)} ${hex.slice(4, 8)} ${hex.slice(8, 12)} ${hex.slice(12, 16)}`
}

/** A checked, ready-to-sign list for `list`. */
function preparedAllowlist(list: GateMessagesAllowlist): PreparedAllowlist {
  const prepared = preparedFor(list)
  return {
    prepared,
    challenge: new Uint8Array(Buffer.from(prepared.challenge, "base64url")),
  }
}

export {
  challengeHex,
  CONTROL_ID,
  direct,
  email,
  entries,
  groupOfThree,
  NONCE,
  now,
  pendingDraft,
  preparedAllowlist,
  preparedFor,
  quiet,
  signedList,
  sms,
  smsGroup,
}
