import type { ObligationItem } from "@/lib/ledger"
import type { Connector } from "@/lib/connectors"
import type { ObligationChangeFailure } from "@/lib/ledger"
import { oneLine } from "@/lib/replies/plain"

/** What the owner waits for someone to answer: the mail's subject, or core's own line about it. */
export function owingSubject({ action, source }: ObligationItem): string {
  const [, asked = ""] = /^Waiting on [^:]+:\s*(.*)$/.exec(action) ?? []
  return (
    oneLine(source.title ?? null, "") ||
    oneLine(asked, "") ||
    oneLine(action, "")
  )
}

/** The line for a Done or Undo that failed. Core's own message is for logs. */
export function closingFailure(reason: ObligationChangeFailure): string {
  switch (reason) {
    case "not_found":
      return "This conversation is gone."
    case "unauthenticated":
      return "Sign in again to change this."
    case "forbidden":
      return "You do not have access to change this."
    case "network":
      return "Connection lost. Try again."
    default:
      return "eido could not save this. Try again."
  }
}

/** The mail accounts whose conversations are missing now, in one line. */
export function pausedMail(connectors: readonly Connector[]): string | null {
  const names = connectors.flatMap(({ name, health, enabled }) =>
    health === "healthy" && enabled
      ? []
      : name === "gmail"
        ? ["Gmail"]
        : name === "proton-mail"
          ? ["Proton Mail"]
          : []
  )
  if (names.length === 0) return null
  return `${names.join(" and ")} paused: newer mail is missing.`
}
