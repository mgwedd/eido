/**
 * The intent kinds one passkey may approve several of at once (ADR 0019): changes to the owner's
 * own to-dos, reminders and events, and clearing an inbox. Everything else (sends, other mail
 * changes, files, deletes, `calendar.*`, `confirm.field`) is approved one at a time. A list of what
 * is allowed, so a new kind is never batched until someone adds it here.
 */
export const BATCH_KINDS: ReadonlySet<string> = new Set([
  "things.add_todo",
  "things.add_project",
  "things.update_todo",
  "things.schedule_todo",
  "things.complete_todo",
  "things.cancel_todo",
  "apple.reminder_create",
  "apple.reminder_complete",
  "apple.event_create",
  "apple.event_update",
  // Each names its exact messages, can be undone and tells nobody, so two accounts take one passkey.
  // Only with others of its kind (`batchTogether`).
  "email.sort",
])

/** Whether a stored intent may be part of a batch: a listed kind with no injection flag. */
export function batchEligible(kind: unknown, injectionJson: unknown): boolean {
  return (
    typeof kind === "string" && BATCH_KINDS.has(kind) && injectionJson === null
  )
}

/**
 * Whether one passkey may cover both kinds. Clearing an inbox is thousands of messages, so it is
 * never one line among the to-dos: it goes with clearing another account's inbox and nothing else.
 */
export function batchTogether(kind: unknown, other: unknown): boolean {
  return (kind === "email.sort") === (other === "email.sort")
}
