// The words for clearing mail in batches: the card, the approval and the Queue say it the same way.
import {
  actWords,
  type GateMailSortStatus,
  type MailSortChange,
} from "@eido/schemas"
import { count as counted } from "@/lib/replies/waiter"
import { thingHref } from "@/lib/things"

export const count = (n: number): string => n.toLocaleString("en-US")

/** "1 email", "4,812 emails". */
export const emails = (n: number): string => counted(n, "email")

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

/** The one word for what an approval does. Mail that keeps its place is not called cleared. */
export const clearVerb = (groups: readonly Counted[]): "Clear" | "Update" =>
  groups.some(({ change }) => leavesInbox(change)) ? "Clear" : "Update"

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

/**
 * "8 no longer in the inbox": one line per reason a message was left alone. What a run did not get
 * to is said by `endedNotice` instead when the owner did not press Stop.
 */
export const skippedWords = ({
  skipped,
  endedBy,
}: Pick<GateMailSortStatus, "skipped" | "endedBy">): string[] =>
  skipped
    .filter(({ reason }) => reason !== "stopped" || endedBy === null)
    .map(({ reason, count: n }) => `${count(n)} ${SKIPPED[reason]}`)

export type NoticeLink = { label: string; href: string }

/** Where the owner says what eido may do, with every line of theirs about it. */
export const RULES_LINK: NoticeLink = {
  label: "Who gets what",
  href: thingHref("access", { party: "eido" }),
}

/**
 * What to look for there. The refusal comes through core, which is never told whose line it was, so
 * this names nobody; the screen it leads to shows each of the owner's lines.
 */
export const RULES_HINT = `One sender or more in these groups may be set to “${actWords("eido", "email", 0)}” for eido.`

type EndedBy = NonNullable<GateMailSortStatus["endedBy"]>

const ENDED: Readonly<
  Record<
    EndedBy,
    (status: GateMailSortStatus, name: string) => [string, NoticeLink?]
  >
> = {
  rules: () => ["Your access rules stopped this", RULES_LINK],
  passkey: () => [
    "The passkey that approved this was revoked",
    { label: "Passkeys and devices", href: thingHref("devices") },
  ],
  connection: ({ connector }, name) => [
    `The ${name} connection was turned off or changed`,
    { label: "Connections", href: thingHref("connections", { connector }) },
  ],
  again: () => ["You asked for the same again, so this one was let go"],
  lapsed: () => ["This could not begin in time"],
  restored: () => ["eido was restored from a backup, so this went no further"],
  altered: () => ["This no longer matched what you approved"],
}

/**
 * "Your access rules stopped this: 1,204 left as they were", and where to change it. Undefined when
 * the run got to every message, or the owner pressed Stop.
 */
export function endedNotice(
  status: GateMailSortStatus,
  name: string
): { text: string; link?: NoticeLink } | undefined {
  if (status.endedBy === null) return undefined
  const [why, link] = ENDED[status.endedBy](status, name)
  const left = status.skipped.find(({ reason }) => reason === "stopped")?.count
  return {
    // A run that never began has said already that nothing was changed.
    text: left === undefined ? `${why}.` : `${why}: ${leftWords(left)}.`,
    ...(link === undefined ? {} : { link }),
  }
}

/** "1,204 left as they were". */
const leftWords = (n: number): string =>
  `${count(n)} left as ${n === 1 ? "it was" : "they were"}`

const partlyOf = ({ groups }: Pick<GateMailSortStatus, "groups">) =>
  groups.reduce(
    (sum, { partly }) => ({
      labelled: sum.labelled + partly.labelled,
      read: sum.read + partly.read,
    }),
    { labelled: 0, read: 0 }
  )

/** How many messages have a part of the change on them and stay in the inbox. */
const partlyCount = (status: Pick<GateMailSortStatus, "groups">): number => {
  const { labelled, read } = partlyOf(status)
  return labelled + read
}

/** "6 got their label and stay in your inbox": what the mailbox did before it refused the rest. */
function partlyWords(status: GateMailSortStatus): string | undefined {
  const { labelled, read } = partlyOf(status)
  const gotLabel = `${count(labelled)} got ${labelled === 1 ? "its" : "their"} label`
  const wasRead = `${count(read)} ${read === 1 ? "was" : "were"} marked read`
  if (labelled > 0 && read > 0)
    return `${gotLabel} and ${wasRead}, and all stay in your inbox`
  if (labelled + read === 0) return undefined
  const stay = labelled + read === 1 ? "stays" : "stay"
  return `${labelled > 0 ? gotLabel : wasRead} and ${stay} in your inbox`
}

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
  const partly = partlyWords(status)
  const parts = []
  if (leave > 0 || (update === 0 && partly === undefined))
    parts.push(`${count(leave)} cleared`)
  if (update > 0) parts.push(`${count(update)} updated in place`)
  if (partly !== undefined) parts.push(partly)
  const left = status.total - status.done - partlyCount(status)
  if (left > 0) parts.push(leftWords(left))
  const words = parts.join(", ")
  return leave === 0 &&
    status.groups.some(
      (group) => leavesInbox(group.change) && partlyCount({ groups: [group] })
    )
    ? `None moved. ${words}`
    : words
}

/** What a finished batch did to one of its groups. */
export function groupWords(
  group: GateMailSortStatus["groups"][number]
): string {
  if (group.undone > 0) return `${count(group.undone)} put back`
  const stay = partlyCount({ groups: [group] })
  if (stay === 0) return count(group.done)
  const stays = `${count(stay)} ${stay === 1 ? "stays" : "stay"}`
  return group.done === 0 ? stays : `${count(group.done)}, ${stays}`
}

/** Whether Undo has something to put back in one group. */
export const canUndoGroup = (
  group: GateMailSortStatus["groups"][number]
): boolean =>
  group.undone === 0 && group.done + partlyCount({ groups: [group] }) > 0

/** "Undo until Jan 23". */
export const undoUntilWords = (until: string): string =>
  `Undo until ${new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(new Date(until))}`

/** The line for a batch that is under way. */
export function runningWords(status: GateMailSortStatus, name: string): string {
  if (status.state === "undoing")
    return `Putting back ${count(status.undone)} of ${count(status.done + partlyCount(status))}`
  if (status.state === "paused") return `Waiting for ${name}`
  return `${count(status.done)} of ${count(status.total)}`
}

/** How far a batch is, from 0 to 100. */
export function percent(status: GateMailSortStatus): number {
  const [part, whole] =
    status.state === "undoing"
      ? [status.undone, status.done + partlyCount(status)]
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
      return [
        `${name}: ${outcomeWords(status)}`,
        endedNotice(status, name)?.text,
      ]
        .filter((part) => part !== undefined)
        .join(". ")
  }
}
