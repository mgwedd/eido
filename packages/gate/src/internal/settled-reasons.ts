/**
 * Why the gate let a waiting proposal go by itself: the app it is about already answered it, or a
 * newer batch to clear the same inbox took its place (intents.ts). The code is the reason on the
 * intent's history row; the sentence is what Activity says.
 */
export const SETTLED_REASONS = {
  todo_completed: "Already done in Things, so eido let it go",
  todo_canceled: "Already cancelled in Things, so eido let it go",
  reminder_completed: "Already done in Apple Reminders, so eido let it go",
  sort_replaced: "Replaced by a newer choice of what to clear",
} as const

/** Why a change to Things was not made: what stood there could not be kept for its undo. */
export const NOT_KEPT_REASON = "old_text_not_kept"
/** Why an email was not sent: it would not have arrived as the owner approved it. */
export const NOT_AS_WRITTEN_REASON = "not_as_written"

/** The reasons the owner's own word on a change that did not run leaves on its history row. */
export const ALTERED_DISCARDED = "altered_discarded"
export const RESOLVED_HAPPENED = "owner_resolved_happened"
export const RESOLVED_NOT_HAPPENED = "owner_resolved_not_happened"

export type SettledReason = keyof typeof SETTLED_REASONS

export function isSettledReason(reason: unknown): reason is SettledReason {
  return typeof reason === "string" && Object.hasOwn(SETTLED_REASONS, reason)
}
