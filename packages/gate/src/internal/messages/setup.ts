import type { DatabaseSync } from "node:sqlite"
import { messagesScope } from "@eido/schemas"
import type { GateMessagesSetup } from "@eido/schemas"
import { getPinnedManifest } from "../connectors"
import type { GateRequest, Reply } from "../http"
import { MESSAGES_CONNECTOR } from "./destinations"
import { MessagesReaderError } from "./reader-client"
import type { MessagesReader } from "./reader-client"
import { auditMessagesRead, emptyBodyRefusal, readerFailure } from "./routes"
import type { MessagesRouteState } from "./routes"
import { listNow, needsList, signedChoice } from "./scope"
import { sendingState } from "./sending-check"

// What texts need on the Mac, and its state (ADR 0017). The three routes give the same answer: the
// two POSTs first make macOS ask the owner for one permission. Nothing here names a person or a
// conversation, sends a text or turns the connector on or off.

/**
 * How long a POST waits for the owner's answer to macOS, as long as a batch approval waits for its
 * writes. After that it answers with the state so far; the prompt stays up, and a later GET tells
 * how it ended.
 */
export const PROMPT_REPLY_MS = 20_000

function connectorState(db: DatabaseSync): GateMessagesSetup["connector"] {
  try {
    return getPinnedManifest(db, MESSAGES_CONNECTOR) === undefined
      ? "off"
      : "on"
  } catch {
    return "off"
  }
}

function readerStateOf(error: unknown): GateMessagesSetup["reader"] {
  const code = error instanceof MessagesReaderError ? error.code : undefined
  if (code === "session_unavailable") return "not_running"
  if (code === "no_full_disk_access") return "no_disk_access"
  if (code === "schema_mismatch") return "unknown_layout"
  return "failed"
}

type ReaderView = Pick<GateMessagesSetup, "reader" | "contacts" | "open">

async function readerView(
  db: DatabaseSync,
  reader: MessagesReader | undefined
): Promise<ReaderView> {
  const choice = signedChoice(db)
  // Without the rule the choice alone says how many are open.
  const known =
    choice === undefined || needsList(choice)
      ? null
      : messagesScope(choice, []).size
  if (reader === undefined)
    return { reader: "not_installed", contacts: "unknown", open: known }
  let contacts: GateMessagesSetup["contacts"] = "unknown"
  let outdated = false
  try {
    const status = await reader.status()
    contacts = status.contacts ?? "unknown"
    // A reader that does not report its Contacts permission is older than the names request.
    outdated = status.contacts === undefined
    if (!status.fullDiskAccess)
      return {
        reader: outdated ? "outdated" : "no_disk_access",
        contacts,
        open: known,
      }
  } catch (error) {
    return { reader: readerStateOf(error), contacts, open: known }
  }
  try {
    const conversations = await listNow(reader, choice ?? { conversations: [] })
    const open =
      choice === undefined ? null : messagesScope(choice, conversations).size
    auditMessagesRead(db, "conversations", undefined, {
      conversations: conversations.length,
      open: open ?? 0,
    })
    return { reader: outdated ? "outdated" : "ready", contacts, open }
  } catch (error) {
    auditMessagesRead(
      db,
      "conversations",
      `failed.${readerFailure(error).code}`,
      {}
    )
    return {
      reader: outdated ? "outdated" : readerStateOf(error),
      contacts,
      open: known,
    }
  }
}

/** `GET /messages/setup` (phone, session). */
export async function getMessagesSetup(
  state: MessagesRouteState
): Promise<Reply> {
  const body: GateMessagesSetup = {
    ...(await readerView(state.db, state.messages)),
    connector: connectorState(state.db),
    ...sendingState(state.db),
  }
  return { status: 200, body }
}

/** Waits for `work`, but no longer than `ms`. A failure of `work` shows in the state, not here. */
async function answeredWithin(work: Promise<unknown>, ms: number) {
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    work.catch(() => undefined),
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms)
    }),
  ])
  clearTimeout(timer)
}

/** `POST /messages/setup/contacts` (phone, session): macOS asks for Contacts, for the reader. */
export async function askContactsRoute(
  request: GateRequest,
  state: MessagesRouteState,
  replyMs = PROMPT_REPLY_MS
): Promise<Reply> {
  const refused = await emptyBodyRefusal(request)
  if (refused !== undefined) return refused
  if (state.messages !== undefined)
    await answeredWithin(state.messages.askContacts(), replyMs)
  return getMessagesSetup(state)
}

/**
 * `POST /messages/setup/sending` (phone, session): checks that eido may control Messages. Where
 * the gate does not run the scripts itself (the session bridge does), there is no check, and the
 * answer is what is known from real sends.
 */
export async function checkSendingRoute(
  request: GateRequest,
  state: MessagesRouteState,
  replyMs = PROMPT_REPLY_MS
): Promise<Reply> {
  const refused = await emptyBodyRefusal(request)
  if (refused !== undefined) return refused
  if (state.messagesSendingCheck !== undefined)
    await answeredWithin(state.messagesSendingCheck(), replyMs)
  return getMessagesSetup(state)
}
