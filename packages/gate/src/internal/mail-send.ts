import type { Intent } from "@eido/schemas"
import { SessionBridgeOutcomeUnknownError } from "./session-bridge/client"

// What the Gmail and Proton Bridge sends share. A sent email cannot be recalled or taken back, so
// a send that may have gone is never reported as a failure: the executor records it as an unknown
// outcome, keeps its claim and does not run it again.

/** The error the executor records as an unknown outcome (`outcomeUnknown` in session-bridge). */
export function sendOutcomeUnknown(message: string): Error {
  return new SessionBridgeOutcomeUnknownError(message)
}

/**
 * The mail service was never reached, so nothing of the write was sent: the executor gives the
 * claim back and keeps the approval, and Retry runs it.
 */
export class NothingSentError extends Error {
  constructor(cause: unknown) {
    super("the mail service was not reached", { cause })
    this.name = "NothingSentError"
  }
}

const NO_CONNECTION: ReadonlySet<string> = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
])
/** These can also end a connection that was open, so they count only from the connect call. */
const CONNECT_REFUSED: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EADDRNOTAVAIL",
])

/** Whether a failed fetch never opened its connection, so nothing was sent. */
export function neverConnected(error: unknown): boolean {
  for (let current = error, depth = 0; depth < 4; depth++) {
    if (!(current instanceof Error)) return false
    const code: unknown = Reflect.get(current, "code")
    if (
      typeof code === "string" &&
      (NO_CONNECTION.has(code) ||
        (CONNECT_REFUSED.has(code) &&
          Reflect.get(current, "syscall") === "connect"))
    )
      return true
    current = current.cause
  }
  return false
}

/** The headers that keep an answer in the conversation it goes on with (ADR 0026). */
export const threadHeaders = (
  answers: Extract<Intent, { kind: "email.send" }>["answers"]
): { inReplyTo?: string; references?: string } =>
  answers === undefined
    ? {}
    : {
        inReplyTo: answers.messageId,
        references: [...(answers.references ?? []), answers.messageId].join(
          " "
        ),
      }

/** Whether the account that is about to send is the one the owner signed; true when none was named. */
export function sentFromApproved(
  approved: string | undefined,
  sender: string
): boolean {
  return (
    approved === undefined || approved.toLowerCase() === sender.toLowerCase()
  )
}
