import { ASSISTANT_KINDS, KIND_ACCESS } from "@eido/schemas"

/**
 * Whether a kind changes the owner's own plans: their to-dos, reminders and events, as a remote
 * assistant has tools for them. One passkey may approve several of them at once (ADR 0019), and a
 * list may name them by their titles. Sends, mail, files, deletes, `calendar.*` (which writes to
 * guests) and `confirm.field` are none of these.
 */
export function plansKind(kind: string): boolean {
  return ASSISTANT_KINDS.some(
    (own) =>
      own === kind &&
      (KIND_ACCESS[own].area === "todos" ||
        KIND_ACCESS[own].area === "calendar")
  )
}

/**
 * Whether a stored intent may be part of a batch: one of the plans above, or clearing an inbox,
 * with no injection flag. Clearing an inbox names its exact messages, can be undone and tells
 * nobody, so two mail accounts take one passkey.
 */
export function batchEligible(kind: unknown, injectionJson: unknown): boolean {
  return (
    typeof kind === "string" &&
    (plansKind(kind) || kind === "email.sort") &&
    injectionJson === null
  )
}

/**
 * Whether one passkey may cover both kinds. Clearing an inbox is thousands of messages, so it is
 * never one line among the to-dos: it goes with clearing another account's inbox and nothing else.
 */
export function batchTogether(kind: unknown, other: unknown): boolean {
  return (kind === "email.sort") === (other === "email.sort")
}
