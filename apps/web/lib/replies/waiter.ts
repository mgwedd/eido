import type {
  CoreApiMailList,
  CoreApiMailLiveIntent,
  CoreApiMailRow,
} from "@eido/schemas"
import { daysTo } from "@/lib/bill-line"
import type { ObligationItem } from "@/lib/ledger"
import { mailAccountLabel } from "@/lib/connectors"
import { oneLine } from "@/lib/replies/plain"
import type { LooseText, WaitingText } from "@/lib/replies/texts"

export type Channel = CoreApiMailRow["kind"]

/** A conversation with a box for the owner's answer. */
export interface Answering {
  /** Stays the same while it waits, also when a newer message comes. */
  id: string
  channel: Channel
  /** The message that opens the conversation. */
  doc: string
  /** The messages that wait for the answer, for an address that names one of them. */
  docs: readonly string[]
  who: string
  /** The one person a reply goes to, when one is known. */
  address: string | null
  /** Why eido cannot send here: the text can only be copied. */
  copyOnly: "group" | "service" | null
  /** What the gate already holds for this conversation. */
  live: CoreApiMailLiveIntent | null
}

/** Whatever can be answered: an owed reply, or a text conversation that owes none. */
export type Answerable = Waiter | LooseText

/** Someone who waits for the owner's answer, by mail or by text: one per conversation. */
export interface Waiter extends Answering {
  /** The id of a text conversation; null for mail. */
  chat: string | null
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
  /** The conversation as `GET /texts/waiting` has it; null for mail, and where that has no word. */
  text: WaitingText | null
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
    chat: row.chat ?? null,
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
    text: null,
  }
}

/** Whoever has waited longest first; a message without a date goes last. */
export function longestFirst<T extends Pick<Waiter, "since">>(
  waiters: readonly T[]
): T[] {
  const at = ({ since }: T) => {
    const time = since === null ? NaN : Date.parse(since)
    return Number.isNaN(time) ? Infinity : time
  }
  return [...waiters].sort((a, b) =>
    // Two without a date: Infinity minus itself is no number.
    at(a) === at(b) ? 0 : at(a) - at(b)
  )
}

type Person = Pick<Waiter, "address" | "who">

const personKey = ({ address, who }: Person) =>
  (address ?? who).trim().toLowerCase()

/** The card's title: people, since one can wait in two conversations. */
export function waitingTitle(waiting: readonly Person[]): string {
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

/** The calendar day of a moment, in this device's days. A day without a time is that day already. */
export function dayOf(moment: string): string {
  const at = new Date(moment)
  if (moment.length <= 10 || Number.isNaN(at.getTime())) return moment
  const two = (n: number) => String(n).padStart(2, "0")
  return `${String(at.getFullYear())}-${two(at.getMonth() + 1)}-${two(at.getDate())}`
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

/** Always the exact number, and out of how many when one archive cannot take them all. */
export const archiveLabel = (taken: number, inInbox: number): string =>
  taken === inInbox
    ? `Archive ${String(taken)}`
    : `Archive ${String(taken)} of ${inInbox.toLocaleString("en-US")}`
