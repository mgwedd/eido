import { validateIntent } from "@eido/schemas"
import type { MessagesMessage } from "@eido/schemas"
import { WriteRefusedError } from "../executor"
import type {
  UpstreamResult,
  UpstreamWriter,
  WriteRequest,
  WriteTransport,
} from "../executor"
import {
  SessionBridgeOutcomeUnknownError,
  SessionBridgeRefusal,
  SessionUnavailableError,
  bridgeResponseLimit,
  bridgeStdout,
  bridgeTimeout,
} from "../session-bridge/client"
import type { SessionBridge } from "../session-bridge/client"
import { MESSAGES_SEND_DESTINATION } from "./destinations"
import { messagesSendRefusal } from "./refusal"
import type { MessagesReader } from "./reader-client"
import { MESSAGES_CONNECTOR } from "./routes"

// The send path of Messages (ADR 0017, decisions 8 to 12). The signed approval binds the exact
// recipient and text: both are in the intent the approval's hash covers, so a change to either
// is a different intent that no approval matches. This module adds the three checks an approval
// cannot make, each run when the intent is proposed and again at execution, after the claim:
// the conversation is on the owner-signed allowlist, it is a direct chat, and its participants
// are still exactly the recipient the owner approved. A send then goes to the Messages app
// through the pinned script, run by the session bridge or, on the login stack, by the gate
// (direct-send.ts), and chat.db is read back, because `osascript` exits 0 for a message Messages
// could not deliver.

/** The writer for `messages.send`: the intent itself is the request body, and a send has no undo. */
export const MESSAGES_WRITER: UpstreamWriter = {
  kind: "messages.send",
  connector: MESSAGES_CONNECTOR,
  channel: "messages",
  buildRequest: (intent) => ({
    method: "POST",
    url: MESSAGES_SEND_DESTINATION,
    body: intent,
  }),
  intentFromRequest: (request) => request.body,
  inverse: () => null,
}

/** The bridge's own limit for the send script, as for every osascript op (apps/helper/README.md). */
export const MESSAGES_SEND_SCRIPT_MS = 10_000
/** The send's reply is a few bytes; a longer one is refused from its header. */
const MESSAGES_SEND_STDOUT_BYTES = 1024
/** How many of the newest messages the read-back looks through. */
const TAIL_LIMIT = 20
/** How long the read-back waits for chat.db to show the message, and how often it looks. */
export const CONFIRM_TIMEOUT_MS = 20_000
export const CONFIRM_POLL_MS = 500

/**
 * The text as the reader reports it: it trims, and drops the object-replacement and replacement
 * characters. The read-back compares both sides in this form.
 */
export function readBackText(text: string): string {
  return text.replace(/[￼�]/g, "").trim()
}

/** Runs the pinned send script once; a failure says whether anything may have been sent. */
export type MessagesScriptSender = (send: {
  to: string
  service: "iMessage" | "SMS"
  text: string
  idempotencyKey: string
}) => Promise<void>

/** The script through the session bridge. */
function bridgeSender(bridge: SessionBridge): MessagesScriptSender {
  return async ({ to, service, text, idempotencyKey }) => {
    try {
      await bridgeStdout(
        bridge,
        { op: "messages_send", to, service, text, idempotencyKey },
        {
          timeoutMs: bridgeTimeout(MESSAGES_SEND_SCRIPT_MS),
          maxResponseBytes: bridgeResponseLimit(MESSAGES_SEND_STDOUT_BYTES),
        }
      )
    } catch (error) {
      if (error instanceof SessionBridgeRefusal) {
        // The script did not run to the send for these; a limit or a failed run may have sent.
        if (
          error.code === "automation_denied" ||
          error.code === "unknown_script" ||
          error.code === "invalid_request" ||
          error.code === "unknown_op"
        )
          throw new WriteRefusedError(error.code)
        throw new SessionBridgeOutcomeUnknownError(
          "the session bridge stopped the Messages script after it started"
        )
      }
      throw error
    }
  }
}

export type MessagesTransportDeps = {
  /** Absent on the login stack, where `direct` sends instead. */
  bridge: SessionBridge | undefined
  /** The gate's own run of the script, used only when there is no bridge. */
  direct?: MessagesScriptSender | undefined
  /** Absent without the reader: a send then fails with nothing sent. */
  reader: MessagesReader | undefined
  /** The conversations on the owner-signed allowlist now; throws when it cannot be verified. */
  allowlist: () => readonly string[]
  confirmTimeoutMs?: number
  confirmPollMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** The newest of `messages` that is the owner's own text equal to `text`, past `baseline`. */
function ownCopy(
  messages: readonly MessagesMessage[],
  baseline: number,
  text: string
): MessagesMessage | undefined {
  const wanted = readBackText(text)
  return messages
    .filter(
      (message) =>
        message.fromMe &&
        message.rowid > baseline &&
        message.content.kind === "text" &&
        readBackText(message.content.text) === wanted
    )
    .sort((a, b) => a.rowid - b.rowid)[0]
}

/**
 * The transport for the messages connector. Every step before the script runs can only refuse
 * (`WriteRefusedError`) or report that nothing was sent (`SessionUnavailableError`). After it
 * runs, chat.db decides: a message the owner's Messages marked failed is a failed intent, one it
 * marked sent is the result, and no answer within the window is an unknown outcome, never a
 * success. The result carries the message guid and no text, because the executor audits it.
 */
export function createMessagesTransport(
  deps: MessagesTransportDeps
): WriteTransport {
  const sleep = deps.sleep ?? delay
  const now = deps.now ?? Date.now
  const confirmTimeoutMs = deps.confirmTimeoutMs ?? CONFIRM_TIMEOUT_MS
  const confirmPollMs = deps.confirmPollMs ?? CONFIRM_POLL_MS

  return async (request: WriteRequest): Promise<UpstreamResult> => {
    if (request.connector !== MESSAGES_CONNECTOR)
      throw new Error(`unsupported connector "${request.connector}"`)
    const { bridge, reader } = deps
    const send = bridge === undefined ? deps.direct : bridgeSender(bridge)
    if (send === undefined || reader === undefined)
      throw new SessionUnavailableError(
        "Messages sending needs the Messages reader and a way to run the send script"
      )
    const checked = validateIntent(JSON.parse(request.body))
    if (!checked.ok || checked.value.kind !== "messages.send")
      throw new Error("invalid messages.send intent")
    const { args } = checked.value

    // Second check of the allowlist and the conversation, at execution (decision 12).
    let allowed: boolean
    try {
      allowed = deps.allowlist().includes(args.conversation)
    } catch {
      allowed = false
    }
    if (!allowed) throw new WriteRefusedError("conversation_not_allowed")
    let baseline: number
    try {
      const refusal = messagesSendRefusal(args, await reader.conversations())
      if (refusal !== undefined) throw new WriteRefusedError(refusal)
      baseline = Math.max(
        0,
        ...(await reader.tail(args.conversation, TAIL_LIMIT)).map(
          (message) => message.rowid
        )
      )
    } catch (error) {
      if (error instanceof WriteRefusedError) throw error
      // The reader did not answer, so nothing was sent and the approval stays usable.
      throw new SessionUnavailableError("the Messages reader is unavailable")
    }

    await send({
      to: args.to,
      service: args.service,
      text: args.text,
      idempotencyKey: request.idempotencyKey,
    })

    const deadline = now() + confirmTimeoutMs
    for (;;) {
      let found: MessagesMessage | undefined
      try {
        found = ownCopy(
          await reader.tail(args.conversation, TAIL_LIMIT),
          baseline,
          args.text
        )
      } catch {
        // A reader that cannot be reached proves nothing; keep looking until the window ends.
        found = undefined
      }
      if (found?.delivery === "failed")
        throw new WriteRefusedError("undelivered")
      if (found?.delivery === "sent")
        return {
          upstreamRef: found.guid,
          result: { delivered: true, service: args.service },
        }
      if (now() >= deadline)
        throw new SessionBridgeOutcomeUnknownError(
          "the message was handed to Messages and its delivery could not be confirmed"
        )
      await sleep(confirmPollMs)
    }
  }
}
