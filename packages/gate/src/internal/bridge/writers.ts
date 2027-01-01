import MailComposer from "nodemailer/lib/mail-composer"
import { validateIntent } from "@eido/schemas"
import type { Intent } from "@eido/schemas"
import {
  BRIDGE_DESTINATIONS,
  bridgeDestinationFor,
  WriteRefusedError,
} from "../executor"
import { readsAsWritten } from "../mail-read-back"
import type { WrittenMail } from "../mail-read-back"
import { NothingSentError, sentFromApproved, threadHeaders } from "../mail-send"
import { withAsciiDomain } from "../recipients"
import { NOT_AS_WRITTEN_REASON } from "../settled-reasons"
import type {
  UpstreamResult,
  UpstreamWriter,
  WriteRequest,
  WriteTransport,
} from "../executor"
import type {
  Address,
  FoundMessage,
  OutgoingMail,
  ProtonBridge,
} from "./bridge"
import { PROTON_CALENDAR_CONNECTOR, PROTON_CONNECTOR } from "./config"
import { BridgeError, BridgeNotOpenedError } from "./errors"
import { executeCalendarIntent, type ExecuteCalendarOptions } from "./calendar"

// The executor's writers and transport for Proton Bridge (#195). Each approved (or auto-tier)
// intent reaches here only after createExecutor has checked its state, tier, hash, signed
// approval and pinned binding. The request body is the canonical intent itself; the transport
// re-validates it and runs the actions for that intent:
//   email.draft                              append to Drafts (IMAP APPEND)
//   email.send, email.reply, email.forward   send from the assistant identity (SMTP)
//   email.send with draftId                 then move that draft to Trash (IMAP UID MOVE)
//   email.trash                              move to Trash (IMAP UID MOVE), unless several
//                                            messages have the approved Message-ID
// None has an inverse: sends cannot be recalled, and the executor refuses to undo a trash.
// Calendar writes record none either (#416): a cancel or change notifies attendees, so reversing
// one is a new proposal the owner signs, not an Undo.
// A reply or forward acts only on the message the owner approved, named by the SHA-256 of its
// raw bytes (a Message-ID is chosen by its sender and can be copied), and a reply goes only to
// the approved recipients: when the message no longer yields them, nothing is sent.

type BridgeKind = keyof typeof BRIDGE_DESTINATIONS
type BridgeIntent = Extract<Intent, { kind: BridgeKind }>

const isBridgeKind = (kind: string): kind is BridgeKind =>
  bridgeDestinationFor(kind) !== undefined
const isBridgeIntent = (intent: Intent): intent is BridgeIntent =>
  isBridgeKind(intent.kind)

const KINDS = Object.keys(BRIDGE_DESTINATIONS).filter(isBridgeKind)

function writer(kind: BridgeKind): UpstreamWriter {
  const isCalendar = kind.startsWith("calendar.")
  return {
    kind,
    connector: isCalendar ? PROTON_CALENDAR_CONNECTOR : PROTON_CONNECTOR,
    channel: "bridge",
    buildRequest: (intent) => ({
      method: "POST",
      url: BRIDGE_DESTINATIONS[kind],
      body: intent,
    }),
    intentFromRequest: (request) => request.body,
    inverse: () => null,
  }
}

/** One writer per intent kind Bridge runs. */
export const BRIDGE_WRITERS: readonly UpstreamWriter[] = KINDS.map(writer)

/**
 * The writers to register for a gate. A calendar invitation is addressed to the owner, so the
 * calendar writers are offered only when an owner address is configured (#946); the mail writers
 * do not depend on it.
 */
export function bridgeWriters(ownerAddress: string): readonly UpstreamWriter[] {
  return ownerAddress.trim() === ""
    ? BRIDGE_WRITERS.filter(
        (entry) => entry.connector !== PROTON_CALENDAR_CONNECTOR
      )
    : BRIDGE_WRITERS
}

function bridgeIntent(request: WriteRequest): BridgeIntent {
  const parsed: unknown = JSON.parse(request.body)
  const checked = validateIntent(parsed)
  const expectedConnector =
    checked.ok && checked.value.kind.startsWith("calendar.")
      ? PROTON_CALENDAR_CONNECTOR
      : PROTON_CONNECTOR
  if (
    !checked.ok ||
    !isBridgeIntent(checked.value) ||
    checked.value.kind !== request.intentKind ||
    request.connector !== expectedConnector ||
    request.method !== "POST" ||
    BRIDGE_DESTINATIONS[checked.value.kind] !== request.url
  ) {
    throw new BridgeError("bridge_error", "not a Bridge write request")
  }
  return checked.value
}

const lower = (address: string) => address.toLowerCase()

function addresses(list: readonly Address[]): string[] {
  return list
    .map((entry) => withAsciiDomain(entry.address ?? ""))
    .filter((address) => address !== "")
}

/** Recipients of a reply: Reply-To (or From), plus To and Cc for reply-all, minus the identity. */
export function replyRecipients(
  original: FoundMessage,
  replyAll: boolean,
  identity: string
): { to: string[]; cc: string[] } {
  const replyTo = addresses(original.replyTo)
  const seen = new Set([lower(identity)])
  const unique = (list: readonly string[]) =>
    list.filter((address) => {
      if (seen.has(lower(address))) return false
      seen.add(lower(address))
      return true
    })
  const to = unique(replyTo.length > 0 ? replyTo : addresses(original.from))
  if (!replyAll) return { to, cc: [] }
  const others = unique([...addresses(original.to), ...addresses(original.cc)])
  return to.length === 0 ? { to: others, cc: [] } : { to, cc: others }
}

/** True when both lists name the same addresses, ignoring case and order. */
export function sameRecipients(
  a: readonly string[],
  b: readonly string[]
): boolean {
  const left = [...new Set(a.map(lower))].sort()
  const right = [...new Set(b.map(lower))].sort()
  return (
    left.length === right.length &&
    left.every((address, index) => address === right[index])
  )
}

/** The subject with `prefix` added once: "Re: x" stays "Re: x". */
export function prefixed(
  prefix: "Re" | "Fwd",
  subject: string | undefined
): string {
  const text = (subject ?? "").trim()
  const already = prefix === "Re" ? /^re:/i : /^(fwd?|fw):/i
  return already.test(text) ? text : `${prefix}: ${text}`.trim()
}

/** In-Reply-To and References that keep a reply in the original's thread. */
function threading(
  original: FoundMessage
): Pick<OutgoingMail, "inReplyTo" | "references"> {
  if (original.messageId === undefined) return {}
  return {
    inReplyTo: original.messageId,
    references: [original.references, original.messageId]
      .filter((part) => part !== undefined)
      .join(" "),
  }
}

async function original(
  bridge: ProtonBridge,
  messageId: string,
  sha256?: string
): Promise<FoundMessage> {
  const found = await bridge.find(messageId, sha256)
  if (found === undefined)
    throw new BridgeError("not_found", "no such message in Bridge")
  return found
}

/** Cc and Bcc, each only when the intent has it. */
function copies(args: {
  cc?: string[]
  bcc?: string[]
}): Pick<typeof args, "cc" | "bcc"> {
  return {
    ...(args.cc === undefined ? {} : { cc: args.cc }),
    ...(args.bcc === undefined ? {} : { bcc: args.bcc }),
  }
}

/** Refuses, before anything is sent, a message that would not arrive as it was approved. */
async function checkWritten(mail: WrittenMail): Promise<void> {
  if (!(await readsAsWritten(mail)))
    throw new WriteRefusedError(NOT_AS_WRITTEN_REASON)
}

async function draft(
  bridge: ProtonBridge,
  intent: Extract<BridgeIntent, { kind: "email.draft" }>
): Promise<UpstreamResult> {
  const args = intent.args
  const thread =
    args.inReplyToMessageId === undefined
      ? {}
      : threading(await original(bridge, args.inReplyToMessageId))
  await checkWritten({ ...args, text: args.body })
  const node = new MailComposer({
    from: bridge.identity,
    to: args.to,
    ...copies(args),
    subject: args.subject,
    text: args.body,
    ...thread,
    disableFileAccess: true,
    disableUrlAccess: true,
  }).compile()
  // A draft keeps its Bcc header, so the person editing it sees every recipient.
  node.keepBcc = true
  const messageId = node.messageId()
  const saved = await bridge.appendDraft(await node.build())
  return {
    upstreamRef: messageId,
    result: { folder: saved.folder, uid: saved.uid },
  }
}

async function sent(
  bridge: ProtonBridge,
  mail: OutgoingMail & WrittenMail
): Promise<UpstreamResult> {
  await checkWritten(mail)
  const { messageId } = await bridge.send(mail)
  return { upstreamRef: messageId, result: { messageId } }
}

async function run(
  bridge: ProtonBridge,
  intent: BridgeIntent,
  options?: ExecuteCalendarOptions
): Promise<UpstreamResult> {
  switch (intent.kind) {
    case "calendar.create":
    case "calendar.edit":
    case "calendar.delete":
      return executeCalendarIntent(bridge, intent, options)
    case "email.draft":
      return draft(bridge, intent)
    case "email.send": {
      const args = intent.args
      if (!sentFromApproved(intent.from, bridge.identity))
        throw new WriteRefusedError("sender_changed")
      const draftRef =
        args.draftId === undefined
          ? undefined
          : await bridge.locateDraft(args.draftId)
      if (args.draftId !== undefined && draftRef === undefined) {
        throw new BridgeError("not_found", "no such draft in Bridge")
      }
      const result = await sent(bridge, {
        to: args.to,
        ...copies(args),
        subject: args.subject,
        text: args.body,
        ...threadHeaders(intent.answers),
      })
      if (draftRef !== undefined) {
        const { moved } = await bridge.moveToTrash([draftRef])
        if (moved !== 1) {
          throw new BridgeError(
            "not_found",
            "sent draft was not moved to Trash"
          )
        }
      }
      return result
    }
    case "email.reply": {
      // The approved message (by its bytes) and the approved recipients, or nothing is sent.
      const args = intent.args
      const found = await original(bridge, args.messageId, args.messageSha256)
      const { to, cc } = replyRecipients(found, args.replyAll, bridge.identity)
      const approvedCc = args.cc ?? []
      if (!sameRecipients(to, args.to) || !sameRecipients(cc, approvedCc))
        throw new BridgeError(
          "bridge_error",
          "the reply's recipients differ from the approved ones"
        )
      return sent(bridge, {
        to: args.to,
        ...(approvedCc.length === 0 ? {} : { cc: approvedCc }),
        subject: prefixed("Re", found.subject),
        text: intent.args.body,
        ...threading(found),
      })
    }
    case "email.forward": {
      const found = await original(
        bridge,
        intent.args.messageId,
        intent.args.messageSha256
      )
      return sent(bridge, {
        to: intent.args.to,
        subject: prefixed("Fwd", found.subject),
        text: intent.args.note ?? "",
        // The original goes as it is, unparsed: the gate never reads message bodies.
        attachments: [
          {
            filename: "forwarded.eml",
            content: found.raw,
            contentType: "message/rfc822",
          },
        ],
      })
    }
    case "email.trash": {
      // Every message is found first, so one that is missing, or whose id several messages have,
      // moves nothing.
      const refs = []
      for (const id of intent.args.messageIds) {
        const ref = await bridge.locate(id)
        if (ref === undefined)
          throw new BridgeError("not_found", "no such message in Bridge")
        refs.push(ref)
      }
      const { moved } = await bridge.moveToTrash(refs)
      return { upstreamRef: null, result: { moved } }
    }
  }
}

/** The executor transport for Bridge writes: one adapter action per request. */
export function bridgeTransport(
  bridge: ProtonBridge,
  options?: ExecuteCalendarOptions
): WriteTransport {
  return async (request) => {
    let wrote = false
    const writing = async <R>(write: Promise<R>): Promise<R> => {
      const result = await write
      wrote = true
      return result
    }
    try {
      return await run(
        {
          ...bridge,
          send: (mail) => writing(bridge.send(mail)),
          appendDraft: (raw) => writing(bridge.appendDraft(raw)),
          moveToTrash: (refs) => writing(bridge.moveToTrash(refs)),
        },
        bridgeIntent(request),
        options
      )
    } catch (error) {
      if (error instanceof BridgeError && error.code === "id_shared")
        throw new WriteRefusedError("message_id_shared")
      throw error instanceof BridgeNotOpenedError && !wrote
        ? new NothingSentError(error)
        : error
    }
  }
}
