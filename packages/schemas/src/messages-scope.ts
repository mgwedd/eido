import type {
  GateMessagesAllowlist,
  MessagesConversation,
} from "./generated/types"

// Which conversations a signed choice opens (ADR 0017, decision 5). The gate reads by it and the
// picker shows by it, so what the owner sees before the passkey is what is read afterwards.

/** Why a conversation is open. */
export type MessagesOpen = "picked" | "written_to"

/** The most conversations a choice can open at once; the rule stops at the most recent ones. */
export const MAX_OPEN_CONVERSATIONS = 1000
/** A phone number has more digits than any short code. */
const MIN_PHONE_DIGITS = 9

/** Whether a handle can be a person's: a whole phone number or a mail address, never a short code. */
export const personHandle = (handle: string): boolean =>
  /^[^\s@]+@[^\s@]+$/u.test(handle) ||
  (/^\+?[\d().-]+$/u.test(handle) &&
    handle.replace(/\D/gu, "").length >= MIN_PHONE_DIGITS)

/** Whether the rule alone would open it: one person, whom the owner has written to. */
const byRule = (conversation: MessagesConversation): boolean =>
  conversation.style === "direct" &&
  conversation.writtenTo === true &&
  conversation.participants.length === 1 &&
  conversation.participants.every(personHandle)

/** The other person's handle in a direct conversation's guid, `<service>;-;<handle>`. */
const handleIn = (guid: string): string | undefined =>
  guid.split(";-;")[1]?.toLowerCase()

/**
 * The conversations `allowlist` opens, by guid. `conversations` is in the reader's order, newest
 * first. One the owner picked is open even while the reader does not list it, so a picked guid is
 * never dropped here; the rule opens only what the reader reports now. An exception is about the
 * person: macOS can give the same person a new guid, so their handle is matched as well.
 */
export function messagesScope(
  allowlist: GateMessagesAllowlist,
  conversations: readonly MessagesConversation[]
): Map<string, MessagesOpen> {
  const open = new Map<string, MessagesOpen>(
    allowlist.conversations.map((guid) => [guid, "picked"])
  )
  if (allowlist.everyoneWrittenTo !== true) return open
  const except = new Set(allowlist.except)
  const people = new Set(
    [...except]
      .flatMap((guid) => [
        handleIn(guid),
        ...(conversations.find((known) => known.guid === guid)?.participants ??
          []),
      ])
      .map((handle) => handle?.toLowerCase())
  )
  for (const conversation of conversations) {
    if (open.size >= MAX_OPEN_CONVERSATIONS) break
    const { guid } = conversation
    const [person] = conversation.participants
    if (
      !open.has(guid) &&
      !except.has(guid) &&
      !people.has(person?.toLowerCase()) &&
      byRule(conversation)
    )
      open.set(guid, "written_to")
  }
  return open
}
