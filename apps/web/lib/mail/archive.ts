import type { CoreApiMailSender } from "@eido/schemas"
import type { Execution } from "@/lib/mail/approve"
import { countOf } from "@/lib/mail/labels"

/** The most messages one archive covers: core's and the gate's cap. */
export const ARCHIVE_MAX = 50

/** How many messages one archive of this sender takes, the number the owner approves. */
export const archiveCount = (sender: Pick<CoreApiMailSender, "archivable">) =>
  Math.min(sender.archivable, ARCHIVE_MAX)

/**
 * The button's words. "Archive all" only when it takes exactly the messages the row counts;
 * otherwise the number it takes is in the words.
 */
export function archiveLabel(
  sender: Pick<CoreApiMailSender, "archivable" | "messages">
): string {
  const { archivable, messages } = sender
  if (archivable > ARCHIVE_MAX)
    return `Archive newest ${ARCHIVE_MAX} of ${archivable}`
  return archivable === messages
    ? "Archive all"
    : `Archive all ${archivable} in the inbox`
}

export function archiveEnd(execution: Execution, count: number): string {
  switch (execution) {
    case "executed":
      return `Archived ${countOf(count, "message")}.`
    case "refused":
      return "Approved, but the gate refused to run it. Nothing was archived."
    case "failed":
      return "Approved, but it failed. The messages may still be in the inbox."
    default:
      return "Approved, but not confirmed as archived yet."
  }
}
