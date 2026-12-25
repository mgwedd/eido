import {
  validateIntent,
  type AccessConfirm,
  type CoreApiMailSender,
  type GateDecisionResult,
  type GatePrepareApproval,
  type Intent,
} from "@eido/schemas"
import { canonicalize, sha256 } from "@/lib/approval/canonical"
import { confirmStep } from "@/lib/approval/confirm"
import {
  prepareApproval,
  strengthOf,
  type ApprovalFailure,
} from "@/lib/approval/sign"
import { accountIn, restOfFields, type CardField } from "@/lib/queue/card"
import { exact } from "@/lib/replies/plain"
import type { Channel } from "@/lib/replies/waiter"

// The step between the owner's Send and the passkey: what the gate holds must be what is on screen.

/** Everything about a reply that decides who gets it and what it says. */
export interface Message {
  kind: "email.reply" | "email.draft" | "messages.send"
  to: readonly string[]
  /** Copies, blind ones too. A reply from here has none. */
  copies: readonly string[]
  /** It also goes to everyone on the message, whoever `to` names. */
  replyAll: boolean
  /** Only a draft carries its own. */
  subject: string | null
  text: string
  /** The account it goes out from. Null when none is named, or known. */
  from: string | null
  /** Every other part of the payload, the account included. Null when no payload was read yet. */
  rest: readonly CardField[] | null
  /** `rest` holds something Send does not ask for, beyond the account and the conversation. */
  more: boolean
}

/** The arguments a reply has a place of its own for. */
const DRAWN = ["to", "cc", "bcc", "replyAll", "subject", "body", "text"]
/** What says which conversation it belongs to: nothing the owner chooses, so Send expects them. */
const IDS = ["messageId", "inReplyToMessageId", "conversation", "service"]

/** What Send on the card means: one person, this text, that account, nobody and nothing else. */
export const messageOnScreen = (
  channel: Channel,
  to: string,
  text: string,
  from: string | null
): Message => ({
  kind: channel === "mail" ? "email.reply" : "messages.send",
  to: [to],
  copies: [],
  replyAll: false,
  subject: null,
  text,
  from,
  rest: null,
  more: false,
})

function intentIn(prepared: GatePrepareApproval): Intent | null {
  let payload: unknown
  try {
    payload = JSON.parse(prepared.payload)
  } catch {
    return null
  }
  const parsed = validateIntent(payload)
  return parsed.ok && parsed.value.kind === prepared.kind ? parsed.value : null
}

/** The reply in the text a signature would cover, or null when it holds something else. */
export function messageIn(prepared: GatePrepareApproval): Message | null {
  const intent = intentIn(prepared)
  const { kind, payload } = prepared
  const from = accountIn(kind, payload)
  const beside = {
    from,
    rest: restOfFields(kind, payload, DRAWN),
    more:
      restOfFields(kind, payload, [...DRAWN, ...IDS]).length >
      (from === null ? 0 : 1),
  }
  switch (intent?.kind) {
    case "email.reply":
      return {
        ...beside,
        kind: intent.kind,
        to: intent.args.to,
        copies: intent.args.cc ?? [],
        replyAll: intent.args.replyAll,
        subject: null,
        text: intent.args.body,
      }
    case "email.draft":
      return {
        ...beside,
        kind: intent.kind,
        to: intent.args.to,
        copies: [...(intent.args.cc ?? []), ...(intent.args.bcc ?? [])],
        replyAll: false,
        subject: intent.args.subject,
        text: intent.args.body,
      }
    case "messages.send":
      return {
        ...beside,
        kind: intent.kind,
        to: [intent.args.to],
        copies: [],
        replyAll: false,
        subject: null,
        text: intent.args.text,
      }
    default:
      return null
  }
}

const samePeople = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length &&
  a.every((address, i) => address.toLowerCase() === b[i]?.toLowerCase())

/** The same labels and values; what a payload not read yet cannot say must not be there. */
const sameRest = (shown: Message, held: Message) =>
  shown.rest === null
    ? !held.more
    : JSON.stringify(shown.rest) === JSON.stringify(held.rest)

export type Difference = "kind" | "recipient" | "account" | "text" | "other"

export function differenceOf(shown: Message, held: Message): Difference | null {
  if (shown.kind !== held.kind) return "kind"
  if (
    !samePeople(shown.to, held.to) ||
    !samePeople(shown.copies, held.copies) ||
    shown.replyAll !== held.replyAll
  )
    return "recipient"
  if (shown.from !== held.from) return "account"
  if (shown.text !== held.text || shown.subject !== held.subject) return "text"
  return sameRest(shown, held) ? null : "other"
}

/** Everyone a message goes to, copies too. */
export const recipients = (message: Message): string =>
  [
    [...message.to, ...message.copies].map(exact).join(", "),
    ...(message.replyAll ? ["everyone on the message"] : []),
  ].join(" and ")

/** Why nothing was signed, and what the owner now has in front of them. */
export function differenceText(difference: Difference, held: Message): string {
  switch (difference) {
    case "recipient":
      return `Nothing was sent. This goes to ${recipients(held)}. Check it, then press again.`
    case "account":
      return `Nothing was sent. This goes out from ${held.from === null ? "no named account" : exact(held.from)}. Check it, then press again.`
    case "other":
      return "Nothing was sent. eido holds more than you saw. Check it, then press again."
    case "text":
      return "Nothing was sent. eido holds this text, not yours. Check it, then press again."
    case "kind":
      return "Nothing was sent. eido holds this instead of what you chose. Check it, then press again."
  }
}

export type ApprovalCode = ApprovalFailure["code"] | "unreadable"
export type Execution = GateDecisionResult["execution"]

/** A reply that waits in the gate, read from the very text a signature covers. */
export interface Held {
  message: Message
  injection: GatePrepareApproval["injection"]
  /** Whether the gate wants a signature for it or takes a tap. */
  strength: AccessConfirm
}

type HeldLoad =
  | { ok: true; held: Held; prepared: GatePrepareApproval }
  | { ok: false; code: ApprovalCode }

export async function readHeld(
  intentId: string,
  signal?: AbortSignal
): Promise<HeldLoad> {
  const answer = await prepareApproval(intentId, signal)
  if (!answer.ok) return { ok: false, code: answer.error.code }
  const { value: prepared } = answer
  const message = messageIn(prepared)
  return message === null || prepared.intentId !== intentId
    ? { ok: false, code: "unreadable" }
    : {
        ok: true,
        held: {
          message,
          injection: prepared.injection,
          strength: strengthOf(prepared),
        },
        prepared,
      }
}

export type SignOutcome =
  | { status: "approved"; execution: Execution }
  /** The gate holds something else than was on screen. Nothing was signed. */
  | { status: "different"; difference: Difference; held: Held }
  | { status: "failed"; code: ApprovalCode; held: Held | null }

/**
 * Signs a waiting reply, and only when it is the message on screen: same kind, same person, no
 * copies, same account, same text, nothing more. `confirmStep` hashes that same payload again first, so what was compared here
 * is what is approved.
 */
export async function signMessage(
  intentId: string,
  shown: Message
): Promise<SignOutcome> {
  const load = await readHeld(intentId)
  if (!load.ok) return { status: "failed", code: load.code, held: null }
  const { held, prepared } = load
  const difference = differenceOf(shown, held.message)
  if (difference !== null) return { status: "different", difference, held }
  const signed = await confirmStep(prepared)
  return signed.ok
    ? { status: "approved", execution: signed.value.execution }
    : { status: "failed", code: signed.error.code, held }
}

export type ArchiveOutcome =
  | { status: "approved"; execution: Execution }
  /** It would archive other messages than those of the sender on screen. Nothing was signed. */
  | { status: "different"; count: number; strength: AccessConfirm }
  /** `strength` once the gate's text was read. */
  | { status: "failed"; code: ApprovalCode; strength?: AccessConfirm }

/** What the button says it takes, and which messages of the sender on screen those are. */
export type ArchiveOnScreen = NonNullable<CoreApiMailSender["archive"]>

/** Signs a waiting archive, and only when it is one and takes the very messages on screen. */
export async function signArchive(
  intentId: string,
  shown: ArchiveOnScreen
): Promise<ArchiveOutcome> {
  const answer = await prepareApproval(intentId)
  if (!answer.ok) return { status: "failed", code: answer.error.code }
  const intent = intentIn(answer.value)
  if (intent?.kind !== "email.archive" || answer.value.intentId !== intentId)
    return { status: "failed", code: "unreadable" }
  const strength = strengthOf(answer.value)
  const ids = [...new Set(intent.args.messageIds)].sort()
  if (
    ids.length !== shown.messages ||
    (await sha256(canonicalize(ids))) !== shown.idsHash
  )
    return { status: "different", count: ids.length, strength }
  const signed = await confirmStep(answer.value)
  return signed.ok
    ? { status: "approved", execution: signed.value.execution }
    : { status: "failed", code: signed.error.code, strength }
}

/** The line for a signature that was not given or not taken. `nothing` says what did not happen. */
export function approvalText(code: ApprovalCode, nothing: string): string {
  switch (code) {
    case "cancelled":
      return `Cancelled. ${nothing}`
    case "payload_changed":
    case "changed":
    case "unreadable":
      return `This does not match what eido stored. ${nothing}`
    case "network":
    case "invalid_response":
      return "No answer from your Mac. Try again to see where it stands."
    default:
      return `eido did not accept this. ${nothing}`
  }
}
