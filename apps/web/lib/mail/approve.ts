import {
  validateIntent,
  type CoreApiMailRow,
  type GateDecisionResult,
  type GatePrepareApproval,
  type Intent,
} from "@eido/schemas"
import {
  prepareApproval,
  signApproval,
  type ApprovalFailure,
} from "@/lib/approval/sign"

/** Everything about a reply that decides who gets it and what it says. */
export interface ReplyMessage {
  kind: "email.reply" | "email.draft" | "messages.send"
  to: readonly string[]
  /** Copies, blind ones included: a reply from this page has none. */
  copies: readonly string[]
  /** Set when the payload also goes to everyone on the message, whoever `to` names. */
  replyAll: boolean
  text: string
}

/** The message the Mail page shows before it is proposed: one person, this text. */
export function shownReply(
  kind: CoreApiMailRow["kind"],
  to: string | null,
  text: string
): ReplyMessage {
  return {
    kind: kind === "mail" ? "email.reply" : "messages.send",
    to: to === null ? [] : [to],
    copies: [],
    replyAll: false,
    text,
  }
}

function readIntent(prepared: GatePrepareApproval): Intent | null {
  let payload: unknown
  try {
    payload = JSON.parse(prepared.payload)
  } catch {
    return null
  }
  const parsed = validateIntent(payload)
  return parsed.ok && parsed.value.kind === prepared.kind ? parsed.value : null
}

/** The reply in the text the passkey signs, or null when it holds something else. */
export function readReply(prepared: GatePrepareApproval): ReplyMessage | null {
  const intent = readIntent(prepared)
  switch (intent?.kind) {
    case "email.reply":
      return {
        kind: intent.kind,
        to: intent.args.to,
        copies: intent.args.cc ?? [],
        replyAll: intent.args.replyAll,
        text: intent.args.body,
      }
    case "email.draft":
      return {
        kind: intent.kind,
        to: intent.args.to,
        copies: [...(intent.args.cc ?? []), ...(intent.args.bcc ?? [])],
        replyAll: false,
        text: intent.args.body,
      }
    case "messages.send":
      return {
        kind: intent.kind,
        to: [intent.args.to],
        copies: [],
        replyAll: false,
        text: intent.args.text,
      }
    default:
      return null
  }
}

const sameAddresses = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length &&
  a.every((address, i) => address.toLowerCase() === b[i]?.toLowerCase())

/** What differs between the reply on screen and the one that would be signed. */
export type Difference = "recipient" | "text" | "kind"

export function replyDifference(
  shown: ReplyMessage,
  signed: ReplyMessage
): Difference | null {
  if (shown.kind !== signed.kind) return "kind"
  if (
    !sameAddresses(shown.to, signed.to) ||
    !sameAddresses(shown.copies, signed.copies) ||
    shown.replyAll !== signed.replyAll
  )
    return "recipient"
  return shown.text === signed.text ? null : "text"
}

/** A reply that waits in the gate, as its payload has it. */
export interface WaitingReply {
  message: ReplyMessage
  injection: GatePrepareApproval["injection"]
}

export type Execution = GateDecisionResult["execution"]

export type ApproveOutcome =
  | { status: "approved"; execution: Execution }
  /** The payload is not what was on screen. Nothing was signed. */
  | { status: "different"; difference: Difference; waiting: WaitingReply }
  | {
      status: "failed"
      code: ApprovalFailure["code"] | "unreadable"
      waiting: WaitingReply | null
    }

export type WaitingLoad =
  | { ok: true; waiting: WaitingReply; prepared: GatePrepareApproval }
  | { ok: false; code: ApprovalFailure["code"] | "unreadable" }

/** Reads a waiting reply from the gate, its hash checked on this device. */
export async function loadWaiting(
  intentId: string,
  signal?: AbortSignal
): Promise<WaitingLoad> {
  const prepared = await prepareApproval(intentId, signal)
  if (!prepared.ok) return { ok: false, code: prepared.error.code }
  const message = readReply(prepared.value)
  if (message === null || prepared.value.intentId !== intentId)
    return { ok: false, code: "unreadable" }
  return {
    ok: true,
    waiting: { message, injection: prepared.value.injection },
    prepared: prepared.value,
  }
}

/**
 * Signs a proposed reply, and only when its payload is the message on screen: same kind, same
 * recipient, no copies, same text. `signApproval` hashes that same payload again before the
 * passkey, so what was compared here is what is signed.
 */
export async function approveReply(
  intentId: string,
  shown: ReplyMessage
): Promise<ApproveOutcome> {
  const loaded = await loadWaiting(intentId)
  if (!loaded.ok) return { status: "failed", code: loaded.code, waiting: null }
  const { waiting, prepared } = loaded
  const difference = replyDifference(shown, waiting.message)
  if (difference !== null) return { status: "different", difference, waiting }
  const signed = await signApproval(prepared)
  return signed.ok
    ? { status: "approved", execution: signed.value.execution }
    : { status: "failed", code: signed.error.code, waiting }
}

export type ArchiveOutcome =
  | { status: "approved"; execution: Execution }
  /** The intent archives another number of messages than the screen said. Nothing was signed. */
  | { status: "different"; count: number }
  | { status: "failed"; code: ApprovalFailure["code"] | "unreadable" }

/** Signs a proposed archive, and only when it is one and covers the number of messages on screen. */
export async function approveArchive(
  intentId: string,
  shownCount: number
): Promise<ArchiveOutcome> {
  const prepared = await prepareApproval(intentId)
  if (!prepared.ok) return { status: "failed", code: prepared.error.code }
  const intent = readIntent(prepared.value)
  if (intent?.kind !== "email.archive" || prepared.value.intentId !== intentId)
    return { status: "failed", code: "unreadable" }
  const count = new Set(intent.args.messageIds).size
  if (count !== shownCount) return { status: "different", count }
  const signed = await signApproval(prepared.value)
  return signed.ok
    ? { status: "approved", execution: signed.value.execution }
    : { status: "failed", code: signed.error.code }
}

/** The line for an approval that did not happen. */
export function approvalFailure(
  code: ApprovalFailure["code"] | "unreadable",
  nothing: string
): string {
  switch (code) {
    case "cancelled":
      return `Signing cancelled. ${nothing}`
    case "payload_changed":
    case "unreadable":
      return `What the gate holds is not what this page asked for. ${nothing}`
    case "network":
      return "The connection to the gate was lost. Try again to see where it stands."
    case "already_decided":
      return "This was already decided. Reload the page to see where it stands."
    case "verification_failed":
      return `Signature refused. The gate logged this. ${nothing}`
    default:
      return `The gate did not accept this. ${nothing}`
  }
}
