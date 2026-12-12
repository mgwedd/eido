import type { Intent, MessagesConversation } from "@eido/schemas"

// The conversation checks a send must pass, shared by the proposal (the gate's propose route) and
// the execution (the Messages transport), so the two cannot disagree (ADR 0014, decision 12).

type SendIntent = Extract<Intent, { kind: "messages.send" }>
export type MessagesSendArgs = SendIntent["args"]

/**
 * Why a send is refused before anything is sent. `conversation_not_allowed` is the signed
 * allowlist; the others come from the conversation as the reader reports it now.
 */
export type MessagesSendRefusalCode =
  | "conversation_not_allowed"
  | "conversation_not_found"
  | "conversation_not_direct"
  | "participants_changed"
  | "service_changed"

/**
 * The refusal for a send to `args.conversation`, given the conversations the reader lists, or
 * undefined when the send may go ahead. The approved recipient is `args.to`: the conversation
 * must be a direct chat whose only participant is exactly that handle, on the approved service.
 * A group, or a chat whose participant set moved since the owner signed, is refused.
 */
export function messagesSendRefusal(
  args: MessagesSendArgs,
  conversations: readonly MessagesConversation[]
): MessagesSendRefusalCode | undefined {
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
  if (conversation.service !== args.service) return "service_changed"
  return undefined
}
