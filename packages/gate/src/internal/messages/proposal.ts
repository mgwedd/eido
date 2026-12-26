import type { DatabaseSync } from "node:sqlite"
import type { MessagesReader } from "./reader-client"
import { messagesSendRefusal } from "./refusal"
import type { MessagesSendArgs, MessagesSendRefusalCode } from "./refusal"
import { listNow, signedChoice } from "./scope"

/** What the gate found out about a proposed text before it stores it. */
export type MessagesSendCheck =
  | { refusal: MessagesSendRefusalCode }
  /** The recipient's one Contacts name, when there is one. */
  | { refusal?: undefined; name?: string }

/**
 * Why the text cannot be sent now, always from a fresh list of conversations. Throws when the reader
 * does not list them.
 */
export async function sendRefusalNow(
  db: DatabaseSync,
  reader: MessagesReader,
  args: MessagesSendArgs
): Promise<MessagesSendRefusalCode | undefined> {
  const before = signedChoice(db)
  if (before === undefined) return "conversation_not_allowed"
  const conversations = await listNow(reader, before)
  // Read again: the owner may have signed another choice while the reader answered.
  const choice = signedChoice(db)
  return choice === undefined
    ? "conversation_not_allowed"
    : messagesSendRefusal(args, choice, conversations)
}

/**
 * The checks of a proposed text that need the Messages reader. Names that cannot be read are left
 * out, because the text goes to the handle, which the card always shows.
 */
export async function checkProposedSend(
  db: DatabaseSync,
  reader: MessagesReader,
  args: MessagesSendArgs
): Promise<MessagesSendCheck> {
  const refusal = await sendRefusalNow(db, reader, args)
  if (refusal !== undefined) return { refusal }
  try {
    const found = await reader.names([args.to])
    const name = found === "outdated" ? undefined : found.names.get(args.to)
    return name === undefined ? {} : { name }
  } catch {
    return {}
  }
}
