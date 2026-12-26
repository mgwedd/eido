import type {
  GateMessagesAllowlist,
  MessagesConversation,
} from "./generated/types"

// Which conversations a signed choice opens (ADR 0017, decision 5). The gate reads by it and the
// picker shows by it, so what the owner sees before the passkey is what is read afterwards.

/** Why a conversation is open. */
export type MessagesOpen = "picked" | "written_to"

/**
 * The most conversations a choice can open at once. The rule stops at the most recent ones, and goes
 * on to the next when one of them closes.
 */
export const MAX_OPEN_CONVERSATIONS = 1000
/** A phone number has more digits than any short code. */
const MIN_PHONE_DIGITS = 9

/** The last digits of a whole phone number, or undefined for any other handle. */
function phoneEnding(handle: string): string | undefined {
  if (!/^\+?[\d().-]+$/u.test(handle)) return undefined
  const digits = handle.replace(/\D/gu, "")
  return digits.length >= MIN_PHONE_DIGITS
    ? digits.slice(-MIN_PHONE_DIGITS)
    : undefined
}

/** Whether a handle can be a person's: a whole phone number or a mail address, never a short code. */
export const personHandle = (handle: string): boolean =>
  /^[^\s@]+@[^\s@]+$/u.test(handle) || phoneEnding(handle) !== undefined

/**
 * Whether a handle is one of `handles`, for closing only. Two numbers with the same last nine digits
 * count as one, since the forms of one number differ before them: with a country code or without,
 * with a zero or a mobile digit in front ("+52 1 55…" and "+52 55…"). Two people's numbers that only
 * look alike this way close together, which is the safe mistake; one the owner picks stays open.
 */
function oneOf(handles: Iterable<string>): (handle: string) => boolean {
  const known = new Set<string>()
  const formsOf = (handle: string): string[] => {
    const ending = phoneEnding(handle)
    return [handle.toLowerCase(), ...(ending === undefined ? [] : [ending])]
  }
  for (const handle of handles)
    for (const form of formsOf(handle)) known.add(form)
  return (handle) => formsOf(handle).some((form) => known.has(form))
}

/** Whether the rule alone would open it: one person, whom the owner has written to. */
const byRule = (conversation: MessagesConversation): boolean =>
  conversation.style === "direct" &&
  conversation.writtenTo === true &&
  conversation.participants.length === 1 &&
  conversation.participants.every(personHandle)

/** The other person's handle in a direct conversation's guid, `<service>;-;<handle>`. */
const handleIn = (guid: string): string | undefined => guid.split(";-;")[1]

/**
 * The conversations `allowlist` opens, by guid. `conversations` is in the reader's order, newest
 * first. One the owner picked is open even while the reader does not list it, so a picked guid is
 * never dropped here; the rule opens only what the reader reports now.
 *
 * An exception covers the number or address of its conversation, in every form of the number and
 * under every guid, because macOS can list the same one anew. It covers nothing else of that person:
 * another number or address of theirs is a conversation of its own, with an exception of its own.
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
  const excepted = oneOf([
    ...[...except].flatMap((guid) => handleIn(guid) ?? []),
    ...conversations
      .filter(({ guid }) => except.has(guid))
      .flatMap(({ participants }) => participants),
  ])
  for (const conversation of conversations) {
    if (open.size >= MAX_OPEN_CONVERSATIONS) break
    const { guid, participants } = conversation
    if (
      !open.has(guid) &&
      !except.has(guid) &&
      byRule(conversation) &&
      !participants.some(excepted)
    )
      open.set(guid, "written_to")
  }
  return open
}

/**
 * Whether `after` asks for nothing that `before` does not: every pick was picked, the rule was on,
 * and every exception still holds, whatever Messages holds now or later. It goes by the choices
 * alone, so a conversation the old rule opens and the new choice picks counts as more: a pick stays
 * open where the rule may not.
 *
 * One conversation can still open this way. A choice opens at most `MAX_OPEN_CONVERSATIONS`, and
 * where the rule covers more than that, closing one makes room for the rule's next one. The owner
 * signed the rule, which says that it opens everyone they wrote to, so no new signature is asked for.
 */
export function opensNoMore(
  before: GateMessagesAllowlist,
  after: GateMessagesAllowlist
): boolean {
  const picked = new Set(before.conversations)
  if (!after.conversations.every((guid) => picked.has(guid))) return false
  if (after.everyoneWrittenTo !== true) return true
  const except = new Set(after.except)
  return (
    before.everyoneWrittenTo === true &&
    (before.except ?? []).every((guid) => except.has(guid))
  )
}
