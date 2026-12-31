import type { DatabaseSync } from "node:sqlite"
import { KIND_LIFETIME, validateIntent } from "@eido/schemas"
import type { Intent } from "@eido/schemas"
import type { ProtonBridge } from "./bridge/bridge"
import { intentBindings } from "./connectors"
import { answersSince, decidePending } from "./intents"
import type { MessagesReader } from "./messages/reader-client"
import { scopeForRead, signedChoice } from "./messages/scope"

// A reply answers the conversation as it stood when it was proposed. Once anyone has written there
// since, the owner included, it may no longer fit, so it lapses. As in settled.ts, only the gate
// decides this, from its own reads of the mailbox or Messages: core cannot say it. A read that
// fails settles nothing: what waits stays, and what was approved is not sent.

/**
 * Whether anyone wrote in the conversation an intent answers after `since`. Drafts, Trash and spam
 * do not count. Throws when the conversation cannot be read.
 */
export type ConversationCheck = (
  intent: Intent,
  since: number
) => Promise<boolean>

/** Whether an intent of this kind lapses when its conversation moves on. */
export const answersConversation = (kind: Intent["kind"]): boolean =>
  KIND_LIFETIME[kind].conversation === true

/** The newest messages looked through: the most the reader gives at once. */
const TAIL_LIMIT = 50

/** The check for a reply that goes out through Proton Bridge. */
export function bridgeConversation(bridge: ProtonBridge): ConversationCheck {
  return async (intent, since) => {
    if (intent.kind !== "email.reply") throw new Error("not an email reply")
    const { messageId, messageSha256 } = intent.args
    return bridge.threadMoved(messageId, messageSha256, new Date(since))
  }
}

/**
 * The check for a text. The gate reads only conversations that the owner's signed choice opens, so
 * one that it closed is not read and not judged here: the send refuses it with its own code.
 */
export function messagesConversation(
  db: DatabaseSync,
  reader: MessagesReader
): ConversationCheck {
  return async (intent, since) => {
    if (intent.kind !== "messages.send") throw new Error("not a text")
    const { conversation } = intent.args
    const choice = signedChoice(db)
    if (choice === undefined) throw new Error("the signed choice is in doubt")
    if (!(await scopeForRead(reader, choice)).has(conversation)) return false
    const messages = await reader.tail(conversation, TAIL_LIMIT)
    return messages.some(
      ({ chat, sentAt }) => chat === conversation && Date.parse(sentAt) > since
    )
  }
}

/**
 * One check over each connector's own, by connector name. A conversation is read only through the
 * connector its reply would go out through now, so one the owner turned off is never read.
 */
export function conversationCheck(
  db: DatabaseSync,
  checks: Readonly<Record<string, ConversationCheck>>
): ConversationCheck {
  return async (intent, since) => {
    const bindings = intentBindings(db, intent.kind).filter(
      ({ connector }) =>
        !("connector" in intent) || connector === intent.connector
    )
    const name = bindings.length === 1 ? bindings[0]?.connector : undefined
    if (name === undefined || !Object.hasOwn(checks, name))
      throw new Error("no connector can read this conversation")
    const health = db
      .prepare("SELECT health FROM connectors WHERE name = ?")
      .get(name)?.["health"]
    const check = checks[name]
    if (check === undefined || health === "open")
      throw new Error("the connector cannot be read now")
    return check(intent, since)
  }
}

/**
 * Lets go of a waiting reply whose conversation moved on, and says whether it did. False, and it
 * stays, when the conversation cannot be read. Unlike a settled to-do there is no hold after its
 * card was opened: a reply that no longer fits must not be signed.
 */
export async function letGoMoved(
  db: DatabaseSync,
  intentId: string,
  check: ConversationCheck
): Promise<boolean> {
  try {
    const row = db
      .prepare(
        "SELECT payload_json FROM intents WHERE id = ? AND state = 'pending'"
      )
      .get(intentId)
    if (row === undefined) return false
    const stored = validateIntent(JSON.parse(String(row["payload_json"])))
    if (!stored.ok || !answersConversation(stored.value.kind)) return false
    if (!(await check(stored.value, answersSince(db, intentId)))) return false
    return (
      decidePending(db, intentId, "rejected", "system", {
        reason: "lapsed_moved_on",
      }) !== undefined
    )
  } catch {
    return false
  }
}
