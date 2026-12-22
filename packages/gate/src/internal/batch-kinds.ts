/**
 * The intent kinds one passkey may approve several of at once (ADR 0019): changes to the owner's
 * own to-dos, reminders and events. Everything else (sends, mail, files, deletes, `calendar.*`,
 * `confirm.field`) is approved one at a time. A list of what is allowed, so a new kind is never
 * batched until someone adds it here.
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
])

/** Whether a stored intent may be part of a batch: a listed kind with no injection flag. */
export function batchEligible(kind: unknown, injectionJson: unknown): boolean {
  return (
    typeof kind === "string" && BATCH_KINDS.has(kind) && injectionJson === null
  )
}
