import type { DatabaseSync } from "node:sqlite"
import { messagesScope } from "@eido/schemas"
import type {
  GateMessagesAllowlist,
  MessagesConversation,
  MessagesOpen,
} from "@eido/schemas"
import { payloadHash } from "../canonical"
import { approvedMessagesAllowlist } from "./allowlist"
import type { MessagesReader } from "./reader-client"

// Which conversations are open now (ADR 0017, decision 5): the owner's verified choice and the
// reader's list, through `messagesScope`. Every read, the picker and both checks of a send ask
// here; nothing else decides from the stored list.

/** How long a read may use the same list of conversations. A send never does. */
export const SCOPE_CACHE_MS = 60_000

type Listed = {
  at: number
  choice: string
  conversations: readonly MessagesConversation[]
}
const cache = new WeakMap<MessagesReader, Listed>()

/** The verified choice, or undefined when it does not verify (tampered, unanchored, stale). */
export function signedChoice(
  db: DatabaseSync
): GateMessagesAllowlist | undefined {
  try {
    return approvedMessagesAllowlist(db)
  } catch {
    return undefined
  }
}

/**
 * Names the choice in force, as each page of a sync names the one it was read under. Undefined when
 * it does not verify. Core keeps no more than this of it, and gives a remote assistant a text only
 * while its last whole sync ran under the same one.
 */
export function choiceInForce(db: DatabaseSync): string | undefined {
  const choice = signedChoice(db)
  return choice === undefined ? undefined : payloadHash(choice)
}

/** The reader's conversations now, kept for the reads of the next minute under this choice. */
export async function listNow(
  reader: MessagesReader,
  choice: GateMessagesAllowlist
): Promise<readonly MessagesConversation[]> {
  const at = Date.now()
  const conversations = await reader.conversations()
  cache.set(reader, { at, choice: payloadHash(choice), conversations })
  return conversations
}

/** The reader's conversations for a read: at most a minute old, and never from another choice. */
export async function listForRead(
  reader: MessagesReader,
  choice: GateMessagesAllowlist
): Promise<readonly MessagesConversation[]> {
  const held = cache.get(reader)
  const age = held === undefined ? Infinity : Date.now() - held.at
  return held !== undefined &&
    age >= 0 &&
    age < SCOPE_CACHE_MS &&
    held.choice === payloadHash(choice)
    ? held.conversations
    : listNow(reader, choice)
}

/** Whether what `choice` opens depends on the reader's list. Without the rule it does not. */
export const needsList = (choice: GateMessagesAllowlist): boolean =>
  choice.everyoneWrittenTo === true

/** The scope of a read. Without the rule the reader is not asked. */
export async function scopeForRead(
  reader: MessagesReader,
  choice: GateMessagesAllowlist
): Promise<ReadonlyMap<string, MessagesOpen>> {
  return messagesScope(
    choice,
    needsList(choice) ? await listForRead(reader, choice) : []
  )
}

/**
 * What the choice alone says about `guid`, for the checks that cannot ask the reader (policy, and
 * a send before its first request). False is final. True under the rule is not: the check with the
 * reader's list (`messagesSendRefusal`) follows it.
 */
export function mayBeOpen(db: DatabaseSync, guid: string): boolean {
  const choice = signedChoice(db)
  return choice !== undefined && choiceMayOpen(choice, guid)
}

export const choiceMayOpen = (
  choice: GateMessagesAllowlist,
  guid: string
): boolean =>
  messagesScope(choice, []).has(guid) ||
  (needsList(choice) && choice.except?.includes(guid) !== true)
