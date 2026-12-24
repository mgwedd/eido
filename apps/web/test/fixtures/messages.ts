// Synthetic fixtures for the Messages conversation picker. Imported by tests only; never by app
// code (enforced by the `web-test-fixtures-are-test-only` rule in .dependency-cruiser.mts).
// Numbers use the reserved 555 range and hosts are example.invalid.
import { createHash } from "node:crypto"
import type {
  GateMessagesAllowlist,
  GateMessagesAllowlistPrepared,
  GateMessagesConversations,
  GateMessagesSetup,
  MessagesConversation,
} from "@eido/schemas"
import type { ConversationEntry } from "@/lib/messages-choice"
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
  writtenTo: true,
  ...over,
})

/** The Contacts names; every other handle has none. */
const NAMES: Readonly<Record<string, string>> = {
  "+15555550101": "Sam Rivera",
  "+15555550102": "Ana Lima",
  "+15555550105": "Sam Rivera",
  "+15555550109": "Kim Osei",
}

const entry = (
  over: MessagesConversation,
  open: ConversationEntry["open"] = null
): ConversationEntry => ({
  conversation: over,
  open,
  names: over.participants.flatMap((handle) => {
    const name = NAMES[handle]
    return name === undefined ? [] : [{ handle, name }]
  }),
})

/** The signed choice, written out by hand: one chat with Sam and the friend without a name. */
const signedList: GateMessagesAllowlist = {
  conversations: ["chat-sam", "chat-friend"],
}

/** What the reader reports, newest first. Two of the chats are with Sam's one number. */
const data: GateMessagesConversations = {
  allowlist: signedList,
  contacts: "granted",
  conversations: [
    entry(
      conversation("chat-sam", {
        participants: ["+15555550101"],
        lastMessageAt: at(9, 7, 9, 14),
      }),
      "picked"
    ),
    entry(
      conversation("chat-trip", {
        style: "group",
        displayName: "Trip planning",
        participants: ["+15555550102", "+15555550103"],
        lastMessageAt: at(9, 6),
      })
    ),
    entry(
      conversation("chat-friend", {
        participants: ["friend@example.invalid"],
        lastMessageAt: at(9, 5),
      }),
      "picked"
    ),
    entry(
      conversation("chat-sam-sms", {
        service: "SMS",
        participants: ["+15555550101"],
        lastMessageAt: at(8, 20),
        writtenTo: false,
      })
    ),
    entry(
      conversation("chat-sam-work", {
        service: "SMS",
        participants: ["+15555550105"],
        lastMessageAt: at(8, 3),
      })
    ),
    entry(
      conversation("chat-code", {
        service: "SMS",
        participants: ["72345"],
        lastMessageAt: at(7, 1),
      })
    ),
    entry(
      conversation("chat-untitled", {
        service: "SMS",
        style: "group",
        participants: ["+15555550106", "+15555550107"],
        lastMessageAt: new Date(2025, 2, 14, 12, 0).toISOString(),
      })
    ),
    entry(
      conversation("chat-kim", {
        participants: ["+15555550109"],
        lastMessageAt: new Date(2025, 2, 10, 12, 0).toISOString(),
        writtenTo: false,
      })
    ),
    entry(
      conversation("chat-sample", { participants: ["sample@example.invalid"] })
    ),
  ],
}

/** The edit that waits for a signature: keep Sam, close the friend, open the group and `sample`. */
const pendingDraft: GateMessagesAllowlist = {
  conversations: ["chat-sam", "chat-trip", "chat-sample"],
}

/** The rule in place of the picks, with one person it must not open. */
const ruleDraft: GateMessagesAllowlist = {
  conversations: ["chat-trip"],
  everyoneWrittenTo: true,
  except: ["chat-friend"],
}

/** `count` people the owner wrote to, newest first, none of them open. */
const many = (count: number): GateMessagesConversations => ({
  allowlist: { conversations: [] },
  contacts: "granted",
  conversations: Array.from({ length: count }, (_, index) =>
    entry(
      conversation(`chat-${index}`, {
        participants: [`friend${index}@example.invalid`],
      })
    )
  ),
})

const setup = (over: Partial<GateMessagesSetup> = {}): GateMessagesSetup => ({
  reader: "ready",
  connector: "on",
  contacts: "granted",
  sending: "ready",
  sendsOver: ["iMessage", "SMS"],
  open: 3,
  ...over,
})

const NONCE = "N".repeat(43)
const CONTROL_ID = "ctl-0001"

const jsonList = (guids: readonly string[]) =>
  `[${guids.map((guid) => JSON.stringify(guid)).join(",")}]`

/** RFC 8785 for this shape only, written independently of the app's canonicalize. */
const canonicalAllowlist = (list: GateMessagesAllowlist) =>
  `{${[
    `"conversations":${jsonList(list.conversations)}`,
    ...(list.everyoneWrittenTo ? ['"everyoneWrittenTo":true'] : []),
    ...(list.except ? [`"except":${jsonList(list.except)}`] : []),
  ].join(",")}}`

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
  data,
  many,
  NONCE,
  now,
  pendingDraft,
  preparedAllowlist,
  preparedFor,
  ruleDraft,
  setup,
  signedList,
}
