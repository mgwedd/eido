import { messagesScope } from "@eido/schemas"
import type {
  GateMessagesAllowlist,
  Intent,
  MessagesConversation,
} from "@eido/schemas"

// The conversation checks a send must pass, shared by the proposal (messages/proposal.ts) and the
// execution (the Messages transport), so the two cannot disagree (ADR 0017, decision 12).

type SendIntent = Extract<Intent, { kind: "messages.send" }>
export type MessagesSendArgs = SendIntent["args"]

/**
 * Why a send is refused before anything is sent. `conversation_not_allowed` is the owner's signed
 * choice; the others come from the conversation as the reader reports it now.
 */
export type MessagesSendRefusalCode =
  | "conversation_not_allowed"
  | "conversation_not_found"
  | "conversation_not_direct"
  | "participants_changed"

/**
 * The refusal for a send to `args.conversation` under the owner's verified `choice`, given the
 * conversations the reader lists now, or undefined when the send may go ahead. The conversation
 * must be open, a direct chat, and its only participant exactly the approved recipient `args.to`.
 *
 * The approved service is not compared with the conversation's. The script sends to `args.to` on
 * the account of `args.service` and never names the chat, so those two decide where the text goes,
 * and both are under the passkey. A direct chat on macOS 26 and later carries iMessage and SMS, and
 * the service its row names can differ from the one its newest message used, so a difference says
 * nothing about the recipient. RCS cannot be approved at all: the intent has no such service.
 */
export function messagesSendRefusal(
  args: MessagesSendArgs,
  choice: GateMessagesAllowlist,
  conversations: readonly MessagesConversation[]
): MessagesSendRefusalCode | undefined {
  if (!messagesScope(choice, conversations).has(args.conversation))
    return "conversation_not_allowed"
  const conversation = conversations.find(
    (entry) => entry.guid === args.conversation
  )
  if (conversation === undefined) return "conversation_not_found"
  if (conversation.style !== "direct") return "conversation_not_direct"
  if (
    conversation.participants.length !== 1 ||
    conversation.participants[0] !== args.to
  )
    return "participants_changed"
  return undefined
}
