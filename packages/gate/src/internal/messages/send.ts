import { validateIntent } from "@eido/schemas"
import type {
  GateMessagesAllowlist,
  MessagesConversation,
  MessagesMessage,
} from "@eido/schemas"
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
import { MESSAGES_CONNECTOR, MESSAGES_SEND_DESTINATION } from "./destinations"
import { messagesSendRefusal } from "./refusal"
import type { MessagesSendArgs } from "./refusal"
import type { MessagesReader } from "./reader-client"
import { choiceMayOpen } from "./scope"

// The send path of Messages (ADR 0017, decisions 8 to 12). The signed approval binds the exact
// recipient and text: both are in the intent the approval's hash covers, so a change to either
// is a different intent that no approval matches. This module adds the three checks an approval
// cannot make, each run when the intent is proposed and again at execution, after the claim:
// the owner's signed choice opens the conversation, it is a direct chat, and its participants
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
 * How much older than the start of the script this send's message may look. Both times come from the
 * same Mac, but the gate's clock can be a virtual machine's, which drifts by seconds. A larger drift
 * leaves the outcome unknown.
 */
export const SENT_AT_SKEW_MS = 5_000

/**
 * The text as the reader reports it: it trims, and drops the object-replacement and replacement
 * characters. Line ends and composed characters may change on the way through Messages. The
 * read-back compares both sides in this form.
 */
export function readBackText(text: string): string {
  return text
    .replace(/[\uFFFC\uFFFD]/g, "")
    .replace(/\r\n?/g, "\n")
    .normalize("NFC")
    .trim()
}

/** Whether the reader could withhold `text` as a one-time code or a sign-in link. */
const couldBeRedacted = (text: string): boolean =>
  /\p{Nd}|:\/\/|www\./iu.test(text)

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
  /** The owner's signed choice now; throws when it cannot be verified. */
  allowlist: () => GateMessagesAllowlist
  confirmTimeoutMs?: number
  confirmPollMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** A message chat.db shows for a send. `withheld`: its text is not there to compare. */
type OwnCopy = { message: MessagesMessage; withheld: boolean }

/**
 * The owner's own message past `baseline` that is this send, once chat.db says how it ended. One
 * written before `since` is not: another device's old messages get new rows when they sync in.
 *
 * A text that holds a code never reads back: the reader withholds it. It is taken for this send
 * only when it is the one own message since the watermark, and only for an approved text that the
 * reader could have withheld; with any other own message there, nothing says which one it is.
 *
 * With several copies of the text, such as one the owner typed at the same moment, the send ended
 * the way all of them did, or it is not known how.
 */
function ownCopy(
  messages: readonly MessagesMessage[],
  baseline: number,
  since: number,
  text: string
): OwnCopy | undefined {
  const wanted = readBackText(text)
  const own = messages
    .filter((message) => message.fromMe && message.rowid > baseline)
    .sort((a, b) => a.rowid - b.rowid)
  const inTime = own.filter(({ sentAt }) => Date.parse(sentAt) >= since)
  const same = inTime.filter(
    ({ content }) =>
      content.kind === "text" && readBackText(content.text) === wanted
  )
  const withheld =
    same.length === 0 &&
    own.length === 1 &&
    own[0]?.content.kind === "redacted" &&
    couldBeRedacted(text)
  const copies = withheld ? inTime : same
  const [message] = copies
  return message !== undefined &&
    new Set(copies.map(({ delivery }) => delivery)).size === 1
    ? { message, withheld }
    : undefined
}

/** Runs the work of one conversation in turn: two sends there must not read back each other. */
function inTurn(): <T>(
  conversation: string,
  work: () => Promise<T>
) => Promise<T> {
  const last = new Map<string, Promise<unknown>>()
  return async (conversation, work) => {
    const before = last.get(conversation) ?? Promise.resolve()
    const mine = before.then(work, work)
    last.set(conversation, mine)
    try {
      return await mine
    } finally {
      if (last.get(conversation) === mine) last.delete(conversation)
    }
  }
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
  const turns = inTurn()

  return transport

  async function transport(request: WriteRequest): Promise<UpstreamResult> {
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

    return turns(args.conversation, () =>
      sendOnce(args, request.idempotencyKey, send, reader)
    )
  }

  function choiceNow(): GateMessagesAllowlist {
    try {
      return deps.allowlist()
    } catch {
      throw new WriteRefusedError("conversation_not_allowed")
    }
  }

  function refuseUnlessOpen(
    args: MessagesSendArgs,
    conversations: readonly MessagesConversation[]
  ): void {
    const refusal = messagesSendRefusal(args, choiceNow(), conversations)
    if (refusal !== undefined) throw new WriteRefusedError(refusal)
  }

  async function sendOnce(
    args: MessagesSendArgs,
    idempotencyKey: string,
    send: MessagesScriptSender,
    reader: MessagesReader
  ): Promise<UpstreamResult> {
    // Second check of the choice and the conversation, at execution (decision 12). A conversation
    // that the choice alone closes is refused before the reader is asked anything.
    if (!choiceMayOpen(choiceNow(), args.conversation))
      throw new WriteRefusedError("conversation_not_allowed")
    let conversations: readonly MessagesConversation[]
    let baseline: number
    try {
      conversations = await reader.conversations()
      refuseUnlessOpen(args, conversations)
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
    // The owner may have closed the conversation while the reader answered.
    refuseUnlessOpen(args, conversations)

    const since = now() - SENT_AT_SKEW_MS
    await send({
      to: args.to,
      service: args.service,
      text: args.text,
      idempotencyKey,
    })

    const deadline = now() + confirmTimeoutMs
    /** The withheld message that had ended as the only own one at the look before. */
    let alone: string | undefined
    for (;;) {
      let found: MessagesMessage | undefined
      try {
        const copy = ownCopy(
          await reader.tail(args.conversation, TAIL_LIMIT),
          baseline,
          since,
          args.text
        )
        // Another withheld message can show before the real one, which is then there at a later look.
        if (copy?.withheld !== true || copy.message.guid === alone)
          found = copy?.message
        alone =
          copy?.withheld === true && copy.message.delivery !== undefined
            ? copy.message.guid
            : undefined
      } catch {
        // A reader that cannot be reached proves nothing; keep looking until the window ends.
        found = undefined
      }
      if (found?.delivery === "failed")
        throw new WriteRefusedError("undelivered")
      if (found?.delivery === "sent")
        return {
          upstreamRef: found.guid,
          // Messages may have used another service than the approved one for the same handle.
          result: { delivered: true, service: found.service },
        }
      if (now() >= deadline)
        throw new SessionBridgeOutcomeUnknownError(
          "the message was handed to Messages and its delivery could not be confirmed"
        )
      await sleep(confirmPollMs)
    }
  }
}
