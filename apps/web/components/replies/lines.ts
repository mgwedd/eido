import type {
  CoreApiMailList,
  CoreApiMailRow,
  CoreApiMailSender,
} from "@eido/schemas"
import type { Item } from "@/components/replies/detail"
import type { Closable } from "@/components/replies/use-closing"
import type { ObligationItem } from "@/lib/ledger"
import { owingSubject } from "@/lib/replies/owing"
import { isAnswered, phaseNow } from "@/lib/replies/phase"
import { oneLine } from "@/lib/replies/plain"
import {
  gistOf,
  type JoinedTexts,
  type LooseText,
  type TextGist,
  type WaitingText,
} from "@/lib/replies/texts"
import {
  answerBy,
  count,
  dayText,
  longestFirst,
  partyName,
  waitedText,
  type Answerable,
  type Channel,
  type Waiter,
} from "@/lib/replies/waiter"

/** What comes with the replies: the rest of the mail, and the ledger's side of it. */
export interface Rest {
  list: CoreApiMailList
  owed: readonly ObligationItem[]
  owing: readonly ObligationItem[]
  /** The waiting texts no reply is owed in, and the people that are in no text above. */
  texts: Omit<JoinedTexts, "waiters">
}

/** One line of the list, and what it opens. */
export interface Line {
  key: string
  item: Item
  title: string
  detail: string | TextGist
  unread?: boolean
  aside: string | null
  channel?: Channel
  /** The text conversation it is, as far as this line shows it: what Clear sorts. */
  text?: Pick<WaitingText, "chat" | "seen">
  /** The messages an address can name it by. */
  docs?: readonly string[]
  /** What Done closes, for what is the owner's to close. */
  closable?: Closable
}

const ofWaiter = (waiter: Waiter, now: Date): Line => ({
  key: `reply ${waiter.id}`,
  item: { group: "waiter", waiter },
  title: waiter.who,
  detail: waiter.text?.brief
    ? gistOf(waiter.text, waiter.about)
    : // The row is one line, so what comes last is what is cut.
      [
        ...(waiter.deadline === null ? [] : [answerBy(waiter.deadline, now)]),
        waiter.about,
      ].join(", "),
  unread: waiter.unread === true,
  aside: waitedText(waiter.since, now),
  channel: waiter.channel,
  docs: waiter.docs,
  ...(waiter.text === null ? {} : { text: waiter.text }),
  closable: {
    source: waiter,
    obligationIds: waiter.obligationIds,
    finish: "resolve",
  },
})

export const ofText = (loose: LooseText, now: Date): Line => {
  const { asks, since, newestAt } = loose.text
  return {
    key: `reply ${loose.id}`,
    item: { group: "text", loose },
    title: loose.who,
    detail: gistOf(loose.text, loose.newest),
    // Those that ask stand by how long they wait, the others by their newest text.
    aside: waitedText(asks ? since : newestAt, now),
    channel: loose.channel,
    text: loose.text,
    docs: loose.docs,
  }
}

/** The conversation a line lets the owner answer. */
export const answerableOf = ({ item }: Line): Answerable | undefined =>
  item.group === "waiter"
    ? item.waiter
    : item.group === "text"
      ? item.loose
      : undefined

/** Whether core already said that the reply went out. */
export const isSent = (line: Line): boolean =>
  isAnswered(phaseNow(undefined, answerableOf(line)?.live ?? null))

/**
 * Everyone who asked something, whoever has waited longest first. One that is answered stays listed
 * until its mail is read back, after those who wait.
 */
export function askingLines(
  waiters: readonly Waiter[],
  asking: readonly LooseText[],
  now: Date
): Line[] {
  const lines = longestFirst([
    ...waiters.map((waiter) => ({
      since: waiter.since,
      line: ofWaiter(waiter, now),
    })),
    ...asking.map((loose) => ({
      since: loose.text.since,
      line: ofText(loose, now),
    })),
  ]).map(({ line }) => line)
  return [...lines.filter((line) => !isSent(line)), ...lines.filter(isSent)]
}

/** Whom the title counts a line as: one person can wait in two conversations. */
export const personOf = ({ item, title }: Line) => ({
  who: title,
  address:
    item.group === "waiter"
      ? item.waiter.address
      : item.group === "text"
        ? (item.loose.address ?? item.loose.text.chat)
        : null,
})

const ofOwing = (row: ObligationItem, now: Date): Line => ({
  key: `owing ${String(row.id)}`,
  item: { group: "doc", doc: row.source.documentId },
  title: oneLine(row.party, "Unknown"),
  detail: owingSubject(row),
  aside: waitedText(row.source.occurredAt ?? null, now),
  closable: { source: row, obligationIds: [row.id], finish: "resolve" },
})

const ofPerson = (row: CoreApiMailRow, now: Date): Line => ({
  key: `mail ${row.documentId}`,
  item: { group: "person", row },
  title: partyName(row.sender),
  detail: oneLine(row.subject, "No subject"),
  unread: row.unread === true,
  aside: waitedText(row.date, now),
  channel: row.kind,
})

const ofDate = (
  date: CoreApiMailList["deadlines"][number],
  now: Date
): Line => ({
  key: `date ${String(date.obligationId)}`,
  item: { group: "date", row: date.row },
  title: oneLine(date.action, "Something is due"),
  detail: partyName(date.row.sender),
  aside: dayText(date.dueAt, now),
  closable: {
    source: date,
    obligationIds: [date.obligationId],
    finish: "done",
  },
})

const ofSender = (sender: CoreApiMailSender, notImportant: boolean): Line => ({
  key: `from ${String(sender.own)} ${sender.address}`,
  item: { group: "sender", sender, notImportant },
  title:
    sender.address === "unknown" && sender.name === null
      ? "Unknown sender"
      : partyName(sender),
  detail: [
    oneLine(sender.newest.subject, "No subject"),
    // Null is not known, which says nothing either way.
    ...(sender.unread !== null && sender.unread > 0
      ? [`${String(sender.unread)} unread`]
      : []),
  ].join(", "),
  aside: count(sender.messages, "message"),
  channel: sender.kind,
})

interface QuietGroup {
  name: string
  title: string
  lines: readonly Line[]
}

/** The rest of the list, each group behind its heading. */
export function quietGroups(
  { list, owing, texts: { people } }: Rest,
  { filtered, business }: { filtered: boolean; business: boolean },
  now: Date
): QuietGroup[] {
  const { deadlines, others, notImportant, totals } = list
  return [
    {
      name: "owing",
      title: `You wait for ${count(owing.length, "reply", "replies")}`,
      // The ledger has no search, so with one these would not be what was asked for.
      lines: filtered ? [] : owing.map((row) => ofOwing(row, now)),
    },
    // Core does not say which business the rest of the mail is for.
    ...(business
      ? []
      : [
          {
            name: "people",
            title: `${count(people.length, "other conversation")} with people`,
            lines: people.map((row) => ofPerson(row, now)),
          },
          {
            name: "dates",
            title: `${count(deadlines.length, "date")} in your mail`,
            lines: deadlines.map((date) => ofDate(date, now)),
          },
          {
            name: "others",
            title: `${count(totals.messages, "other message")} from ${count(totals.senders, "sender")}`,
            lines: others.map((sender) => ofSender(sender, false)),
          },
          {
            name: "notImportant",
            title: `${count(notImportant.length, "sender")} not important`,
            lines: notImportant.map((sender) => ofSender(sender, true)),
          },
        ]),
  ].filter(({ lines }) => lines.length > 0)
}
