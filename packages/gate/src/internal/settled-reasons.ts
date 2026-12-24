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

export type SettledReason = keyof typeof SETTLED_REASONS

export function isSettledReason(reason: unknown): reason is SettledReason {
  return typeof reason === "string" && Object.hasOwn(SETTLED_REASONS, reason)
}
