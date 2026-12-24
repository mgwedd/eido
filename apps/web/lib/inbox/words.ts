// The words for clearing mail in batches: the card, the approval and the Queue say it the same way.
import type { GateMailSortStatus, MailSortChange } from "@eido/schemas"

export const count = (n: number): string => n.toLocaleString("en-US")

/** "1 email", "4,812 emails". */
export const emails = (n: number): string =>
  `${count(n)} ${n === 1 ? "email" : "emails"}`

/**
 * The name of a group, label or folder inside a sentence. The quotes say where it ends, so a name
 * such as `Old, keep in inbox` does not read as part of what is said around it.
 */
export const quoted = (name: string): string =>
  `“${name.replace(/["“”]/g, "'")}”`

/** Whether a message with this change is out of the inbox afterwards. */
export const leavesInbox = (change: MailSortChange): boolean =>
  change.to !== "stay"

/** Whether the change does anything at all. The gate refuses one that does not. */
export const hasEffect = (change: MailSortChange): boolean =>
  leavesInbox(change) || change.read || change.label !== undefined

/** "Archive, label “Receipts”, mark read": everything the change does to each message. */
export function changeWords(change: MailSortChange): string {
  if (!hasEffect(change)) return "Stays"
  const parts = [
    change.to === "archive"
      ? "Archive"
      : change.to === "folder"
        ? `Move to ${quoted(change.folder ?? "")}`
        : "Keep in inbox",
  ]
  if (change.label !== undefined) parts.push(`label ${quoted(change.label)}`)
  if (change.read) parts.push("mark read")
  return parts.join(", ")
}

export type Counted = { count: number; change: MailSortChange }

/** How many messages leave the inbox and how many only change where they are. */
export function totals(groups: readonly Counted[]): {
  leave: number
  update: number
} {
  let leave = 0
  let update = 0
  for (const group of groups) {
    if (leavesInbox(group.change)) leave += group.count
    else update += group.count
  }
  return { leave, update }
}

/**
 * "Clear 4,812 emails": what one approval does. Mail that keeps its place in the inbox is not
 * called cleared.
 */
export function clearWords(groups: readonly Counted[]): string {
  const { leave, update } = totals(groups)
  if (update === 0) return `Clear ${emails(leave)}`
  if (leave === 0) return `Update ${emails(update)} in place`
  return `Clear ${emails(leave)}, update ${count(update)} in place`
}

type SkipReason = GateMailSortStatus["skipped"][number]["reason"]

const SKIPPED: Readonly<Record<SkipReason, string>> = {
  gone: "no longer in the inbox",
  moved: "moved since",
  sender_changed: "from another sender",
  starred: "starred since",
  refused: "refused by the mailbox",
  stopped: "not reached before Stop",
}

/** "8 no longer in the inbox": one line per reason a message was left alone. */
export const skippedWords = (
  skipped: GateMailSortStatus["skipped"]
): string[] =>
  skipped.map(({ reason, count: n }) => `${count(n)} ${SKIPPED[reason]}`)

/** What a finished batch did, or what its undo put back. */
export function outcomeWords(status: GateMailSortStatus): string {
  if (status.state === "failed") return "Nothing was changed"
  if (status.state === "undone") {
    const kept = status.done - status.undone
    return `${count(status.undone)} put back${kept > 0 ? `, ${count(kept)} left where they are now` : ""}`
  }
  const { leave, update } = totals(
    status.groups.map(({ done, change }) => ({ count: done, change }))
  )
  const parts = []
  if (leave > 0 || update === 0) parts.push(`${count(leave)} cleared`)
  if (update > 0) parts.push(`${count(update)} updated in place`)
  const left = status.total - status.done
  if (left > 0) parts.push(`${count(left)} left as they were`)
  return parts.join(", ")
}

/** "Undo until Jan 23". */
export const undoUntilWords = (until: string): string =>
  `Undo until ${new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(new Date(until))}`

/** The line for a batch that is under way. */
export function runningWords(status: GateMailSortStatus, name: string): string {
  if (status.state === "undoing")
    return `Putting back ${count(status.undone)} of ${count(status.done)}`
  if (status.state === "paused") return `Waiting for ${name}`
  return `${count(status.done)} of ${count(status.total)}`
}

/** How far a batch is, from 0 to 100. */
export function percent(status: GateMailSortStatus): number {
  const [part, whole] =
    status.state === "undoing"
      ? [status.undone, status.done]
      : [
          status.done + status.skipped.reduce((sum, s) => sum + s.count, 0),
          status.total,
        ]
  return whole === 0 ? 0 : Math.min(100, Math.floor((part / whole) * 100))
}

/**
 * What a screen reader hears of a batch. It changes with the state and every quarter of the way,
 * not with every message.
 */
export function announcement(status: GateMailSortStatus, name: string): string {
  const quarter = Math.floor(percent(status) / 25) * 25
  switch (status.state) {
    case "running":
      return `Clearing ${name}, ${quarter}% done`
    case "undoing":
      return `Putting mail back in ${name}, ${quarter}% done`
    case "paused":
      return `Waiting for ${name}`
    case "waiting":
    case "rejected":
      return ""
    default:
      return `${name}: ${outcomeWords(status)}`
  }
}
