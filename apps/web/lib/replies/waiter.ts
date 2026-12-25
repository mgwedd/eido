import type {
  CoreApiMailList,
  CoreApiMailLiveIntent,
  CoreApiMailRow,
  CoreApiMailSender,
} from "@eido/schemas"
import { daysTo } from "@/lib/bill-line"
import type { ObligationItem } from "@/lib/ledger"
import { mailAccountLabel } from "@/lib/connectors"
import { oneLine } from "@/lib/replies/plain"

export type Channel = CoreApiMailRow["kind"]

/** Someone who waits for the owner's answer, by mail or by text: one per conversation. */
export interface Waiter {
  /** Stays the same while the reply is owed, also when a newer message comes. */
  id: string
  channel: Channel
  /** The newest message, which opens the conversation. */
  doc: string
  /** The messages an answer is owed to, for an address that names one of them. */
  docs: readonly string[]
  who: string
  address: string | null
  about: string
  /** When the oldest unanswered message came. */
  since: string | null
  /** The day an answer is due, when one is known. */
  deadline: string | null
  /** Null when it is not known, which is never shown as read. */
  unread: boolean | null
  messages: number
  /** The mailbox it came to. */
  account: string | null
  /** What a reply is prepared, saved and sent by. */
  obligationId: number
  /** Everything Done closes. */
  obligationIds: readonly number[]
  /** Core has prepared a reply, is at it, or could not. */
  prepared: "ready" | "preparing" | "failed"
  outOfDate: boolean
  /** Why eido cannot send here: the text can only be copied. */
  copyOnly: "group" | "service" | null
  /** What the gate already holds for this conversation. */
  live: CoreApiMailLiveIntent | null
}

export const partyName = ({
  name,
  address,
}: {
  name: string | null
  address: string | null
}): string => oneLine(name ?? address, "Unknown sender")

/** The gate's name for the connector of each source of mail. */
const CONNECTORS = { gmail: "gmail", proton: "proton-mail" } as const

/** The account an answer goes out from, as an approval names it; null when it is not known. */
export function sendsFrom(
  { channel, account }: Pick<Waiter, "channel" | "account">,
  accounts: CoreApiMailList["accounts"]
): string | null {
  const found = accounts.find(({ id }) => id === account)
  return channel !== "mail" || found === undefined
    ? null
    : mailAccountLabel(CONNECTORS[found.source], undefined)
}

/** `owed` are the open owed replies in the ledger, which know when each message came. */
export function waiterOf(
  {
    row,
    obligationIds,
    preparation,
    ...rest
  }: CoreApiMailList["needsReply"][number],
  owed: ReadonlyMap<number, ObligationItem>
): Waiter {
  const sources = obligationIds.flatMap((id) => owed.get(id)?.source ?? [])
  const [oldest] = sources
    .flatMap(({ occurredAt }) => occurredAt ?? [])
    .sort((a, b) => Date.parse(a) - Date.parse(b))
  return {
    id: String(Math.min(...obligationIds)),
    channel: row.kind,
    doc: row.documentId,
    docs: [row.documentId, ...sources.map(({ documentId }) => documentId)],
    who: partyName(row.sender),
    address: row.sender.address,
    about: oneLine(row.subject, "No subject"),
    since: oldest ?? row.date,
    unread: row.unread,
    messages: row.messages,
    account: row.account,
    obligationIds,
    prepared: preparation,
    deadline: rest.deadline,
    obligationId: rest.obligationId,
    outOfDate: rest.outOfDate,
    copyOnly: rest.copyOnly,
    live: rest.live,
  }
}

/** Whoever has waited longest first; a message without a date goes last. */
export function longestFirst(waiters: readonly Waiter[]): Waiter[] {
  const at = ({ since }: Waiter) => {
    const time = since === null ? NaN : Date.parse(since)
    return Number.isNaN(time) ? Infinity : time
  }
  return [...waiters].sort((a, b) =>
    // Two without a date: Infinity minus itself is no number.
    at(a) === at(b) ? 0 : at(a) - at(b)
  )
}

const personKey = ({ address, who }: Waiter) =>
  (address ?? who).trim().toLowerCase()

/** The card's title: people, since one can wait in two conversations. */
export function waitingTitle(waiting: readonly Waiter[]): string {
  const people = new Set(waiting.map(personKey)).size
  if (people === 0) return "You owe no replies"
  return people === 1
    ? "1 person waits for a reply"
    : `${String(people)} people wait for a reply`
}

/** How long ago a message came, in this device's days: "today", "1 day", "12 days". */
export function waitedText(
  occurredAt: string | null,
  now: Date
): string | null {
  const then = new Date(occurredAt ?? NaN)
  if (Number.isNaN(then.getTime())) return null
  const day = (date: Date) =>
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
  const days = Math.max(0, Math.round((day(now) - day(then)) / 86_400_000))
  return days === 0 ? "today" : days === 1 ? "1 day" : `${String(days)} days`
}

/** A calendar day as it is said: "today", "Friday", "Jan 4"; with its year when that is another one. */
export function dayText(day: string, now: Date): string {
  const days = daysTo(day, now)
  if (Number.isNaN(days)) return day
  if (days === 0) return "today"
  if (days === 1) return "tomorrow"
  const date = new Date(day.slice(0, 10))
  const year =
    date.getUTCFullYear() !== now.getFullYear() && Math.abs(days) > 180
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    ...(days > 1 && days < 7
      ? { weekday: "long" }
      : {
          month: "short",
          day: "numeric",
          ...(year ? { year: "numeric" } : {}),
        }),
  }).format(date)
}

/** "answer by Friday", or that the day has passed. */
export const answerBy = (day: string, now: Date): string =>
  `answer ${daysTo(day, now) < 0 ? "was due" : "by"} ${dayText(day, now)}`

export const count = (n: number, one: string, many = `${one}s`): string =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`

/** The most messages one archive takes: core's cap and the gate's. */
const ARCHIVE_MOST = 50

/** How many messages one archive of this sender takes: what the owner approves. */
export const archiveCount = ({
  archivable,
}: Pick<CoreApiMailSender, "archivable">): number =>
  Math.min(archivable, ARCHIVE_MOST)

/** Always the exact number, and out of how many when one archive cannot take them all. */
export const archiveLabel = (
  sender: Pick<CoreApiMailSender, "archivable">
): string => {
  const taken = archiveCount(sender)
  return taken === sender.archivable
    ? `Archive ${String(taken)}`
    : `Archive ${String(taken)} of ${sender.archivable.toLocaleString("en-US")}`
}
