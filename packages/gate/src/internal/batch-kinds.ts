import { ASSISTANT_KINDS, KIND_ACCESS } from "@eido/schemas"

/**
 * Whether a kind changes the owner's own plans: their to-dos, reminders and events, as a remote
 * assistant has tools for them. It is what one passkey may approve several of at once (ADR 0019),
 * and what a list may name by its title. Sends, mail, files, deletes, `calendar.*` (which writes to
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

/** Whether a stored intent may be part of a batch: one of the plans above, with no injection flag. */
export function batchEligible(kind: unknown, injectionJson: unknown): boolean {
  return typeof kind === "string" && plansKind(kind) && injectionJson === null
}
