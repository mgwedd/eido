import type {
  CoreApiMailLiveIntent,
  CoreApiReplyDraftResponse,
} from "@eido/schemas"
import type { Execution, ReplyMessage, WaitingReply } from "@/lib/mail/approve"

/** How an approved reply ended. `unconfirmed` is approved with no word yet that it ran. */
export type ReplyEnd =
  "sent" | "saved" | "refused" | "failed" | "unknown" | "unconfirmed"

/** Where the reply on screen stands. */
export type ReplyPhase =
  | { step: "draft"; note: string | null }
  | { step: "working"; label: string }
  /** The gate holds an intent for this thread, and `waiting` is what it says. */
  | {
      step: "waiting"
      intentId: string
      waiting: WaitingReply
      note: string | null
    }
  /** The gate holds an intent that could not be read, so nothing can be signed from here. */
  | { step: "unread"; intentId: string; note: string }
  | { step: "done"; end: ReplyEnd; intentId: string; to: string | null }

/** "Sent" and "saved" only for a write the gate reports as executed. */
export function replyEnd(
  kind: ReplyMessage["kind"],
  execution: Execution
): ReplyEnd {
  switch (execution) {
    case "executed":
      return kind === "email.draft" ? "saved" : "sent"
    case undefined:
      return "unconfirmed"
    default:
      return execution
  }
}

/** What an intent the gate already holds means for this page. */
export function intentStanding(
  intent: Pick<CoreApiMailLiveIntent, "state"> & {
    kind?: string
  }
): "waiting" | "closed" | ReplyEnd {
  switch (intent.state) {
    case "proposed":
    case "pending":
      return "waiting"
    case "executed":
      if (intent.kind === undefined) return "unconfirmed"
      return intent.kind === "email.draft" ? "saved" : "sent"
    case "approved":
      return "unconfirmed"
    case "rejected":
    case "failed":
      return "closed"
  }
}

/**
 * A new proposal in the shape of an intent the thread already has. When core does not name the
 * kind it stays unknown, so an executed one is never called sent on the page's own word.
 */
export function proposedIntent(response: CoreApiReplyDraftResponse): {
  intentId: string
  state: CoreApiMailLiveIntent["state"]
  kind?: string
} {
  return {
    intentId: response.intentId,
    state: response.state,
    ...(response.kind === undefined ? {} : { kind: response.kind }),
  }
}

export function endLine(end: ReplyEnd, to: string | null): string {
  switch (end) {
    case "sent":
      return to === null ? "Sent." : `Sent to ${to}.`
    case "saved":
      return "Saved as a draft in your mailbox."
    case "refused":
      return "Approved, but the gate refused to run it. Nothing was sent."
    case "failed":
      return "Approved, but it failed. It was not sent."
    case "unknown":
      return "Approved, but it is not known whether it went out. Check the thread before you write again."
    case "unconfirmed":
      return "Decided, but not confirmed as done yet."
  }
}

/** Why the message to sign is not the one that was on screen. */
export function differenceLine(
  difference: "recipient" | "text" | "kind",
  signed: ReplyMessage
): string {
  switch (difference) {
    case "recipient":
      return `Nothing was signed: this goes to ${recipients(signed)}. Check it, then approve again.`
    case "text":
      return "Nothing was signed: the waiting text is not the one you had. Check it, then approve again."
    case "kind":
      return "Nothing was signed: this is another action than the one you chose. Check it, then approve again."
  }
}

/** Everyone the payload names, copies included. */
export function recipients(message: ReplyMessage): string {
  const named = [...message.to, ...message.copies].join(", ")
  const all = message.replyAll ? "everyone on the message" : ""
  return [named, all].filter((part) => part !== "").join(" and ")
}
