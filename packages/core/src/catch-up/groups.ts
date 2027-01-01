import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { plainName, withoutHidden } from "@eido/schemas"
import type {
  CoreApiCatchUpGroup,
  CoreApiCatchUpMessages,
  CoreApiCatchUpSender,
  MailSortChange,
} from "@eido/schemas"
import { messageReader, shortAddress } from "../mail/threads"
import { defaultChange } from "./change"
import type { InboxMessage } from "./facts"
import type { OwnMailbox, Place } from "./sort"
import type { OwnerEdits } from "./store"
import { CATEGORIES, isCategory, KEPT, STUCK } from "./types"
import type { Category, FiledEntry } from "./types"

// The groups of the catch-up, from the place of every message and what the owner changed. Each
// message is in exactly one, so together they are the inbox.

const TOP_SENDERS = 5
const EXAMPLES = 3
const PAGE = 100
const MAX_SUBJECT = 300
const MAX_NAME = 60

/** The groups in the order they are shown: what is cleared, then what stays. */
const NAMES: readonly (readonly [string, string])[] = [
  ["newsletters", "Newsletters"],
  ["notices", "Notices"],
  ["receipts", "Receipts"],
  ["accounts", "Accounts"],
  ["travel", "Travel"],
  ["events", "Events"],
  ["social", "Social"],
  ["shopping", "Shopping"],
  ["replies", "Replies"],
  ["dates", "Dates"],
  ["people", "People"],
  ["starred", "Starred"],
  ["recent", "Last 3 days"],
  ["suspicious", "Suspicious"],
  ["unsure", "Not sure"],
  [KEPT, "Kept"],
  [STUCK, "Cannot be moved"],
]
const ORDER = new Map(NAMES.map(([id], index) => [id, index]))
const NAME_OF = new Map(NAMES)

/** Groups that are never cleared, so the owner cannot turn them on. */
export const isLocked = (id: string): boolean => id === KEPT || id === STUCK

/** The id of the group made from one of the owner's labels or folders. */
const mailboxId = (kind: FiledEntry["kind"], name: string): string =>
  `label-${createHash("sha256").update(`${kind}\0${name}`).digest("hex").slice(0, 16)}`

/**
 * The categories by the label that clearing them puts on. Mail that has it was cleared from there,
 * so its senders go on in that group, with what the owner chose for it.
 */
function categoryLabels({ groups }: OwnerEdits): Map<string, Category> {
  const labels = new Map<string, Category>()
  for (const id of CATEGORIES) {
    const edit = groups.get(id)
    const first = NAME_OF.get(id) ?? id
    const { label } =
      edit?.change ?? defaultChange(id, edit?.name ?? first, first)
    if (label !== undefined && !labels.has(plainName(label)))
      labels.set(plainName(label), id)
  }
  return labels
}

export function ownMailboxes(
  db: DatabaseSync,
  edits: OwnerEdits
): Map<string, OwnMailbox> {
  const cleared = categoryLabels(edits)
  return new Map(
    db
      .prepare("SELECT DISTINCT kind, name FROM catch_up_labels")
      .all()
      .map((row) => {
        const kind = row["kind"] === "folder" ? "folder" : "label"
        const name = String(row["name"])
        const id = mailboxId(kind, name)
        const category =
          kind === "label" ? cleared.get(plainName(name)) : undefined
        return [
          id,
          { id, kind, name, ...(category === undefined ? {} : { category }) },
        ]
      })
  )
}

export interface Group {
  id: string
  name: string
  kind: CoreApiCatchUpGroup["kind"]
  on: boolean
  change: MailSortChange
  messages: InboxMessage[]
  why: ReadonlyMap<InboxMessage, Place["why"]>
  /** Which messages these are, whatever their order: see `digestOf`. */
  digest: string
}

/** Names the messages of a group, so that a clear request can say which ones the owner saw. */
function digestOf(messages: readonly InboxMessage[]): string {
  const identities = messages.map(({ source, mailbox, id, ref, sender }) =>
    // Only a message without an id needs its ref: a ref is what the message says of itself.
    JSON.stringify([source, mailbox, id, sender, ...(id === null ? [ref] : [])])
  )
  return createHash("sha256")
    .update(JSON.stringify(identities.sort()))
    .digest("hex")
}

/** The address a sender is shown and counted under. */
const UNKNOWN = "unknown"
const addressOf = ({ sender }: InboxMessage): string =>
  sender === "" ? UNKNOWN : shortAddress(sender)

const dateOf = ({ date, mail }: InboxMessage): string | null =>
  date ?? mail?.date ?? null
const time = (message: InboxMessage): number => {
  const at = Date.parse(dateOf(message) ?? "")
  return Number.isNaN(at) ? 0 : at
}

export function groupInbox(
  messages: readonly InboxMessage[],
  places: readonly Place[],
  { groups: edits }: OwnerEdits
): Group[] {
  const found = new Map<
    string,
    {
      place: Place
      messages: InboxMessage[]
      why: Map<InboxMessage, Place["why"]>
    }
  >()
  for (const [index, message] of messages.entries()) {
    const place = places[index]
    if (place === undefined) continue
    const known = found.get(place.group)
    if (known === undefined)
      found.set(place.group, {
        place,
        messages: [message],
        why: new Map([[message, place.why]]),
      })
    else {
      known.messages.push(message)
      known.why.set(message, place.why)
    }
  }
  const groups = [...found]
    .map(([id, { place, messages: held, why }]): Group => {
      const edit = isLocked(id) ? undefined : edits.get(id)
      const first = cut(NAME_OF.get(id) ?? place.own?.name ?? id, MAX_NAME)
      const name = edit?.name ?? first
      return {
        id,
        name,
        kind: place.kind,
        on:
          edit?.on ??
          (!isLocked(id) && (isCategory(place.kind) || place.kind === "label")),
        change:
          edit?.change ?? defaultChange(place.kind, name, first, place.own),
        // Newest first; the sort is stable, so equal dates keep the mailbox's order.
        messages: held.sort((a, b) => time(b) - time(a)),
        why,
        digest: digestOf(held),
      }
    })
    .sort(
      (a, b) =>
        // The owner's own labels come after the categories, before what stays.
        rank(a) - rank(b) || b.messages.length - a.messages.length
    )
  nameApart(groups)
  return groups
}

/**
 * Gives each group a name the gate takes: no hidden characters, and none that another has. The
 * owner's labels can have both, and a folder may be called like a category.
 */
function nameApart(groups: readonly Group[]): void {
  const taken = new Set<string>()
  for (const group of groups) {
    const name = withoutHidden(group.name).trim() || "No name"
    let free = name
    for (let n = 2; taken.has(plainName(free)); n++) {
      const end = ` ${String(n)}`
      free = cut(name, MAX_NAME - end.length) + end
    }
    taken.add(plainName(free))
    group.name = free
  }
}

/** The start of a name, with no emoji or letter cut in half. */
function cut(name: string, length: number): string {
  let start = ""
  for (const { segment } of new Intl.Segmenter().segment(name)) {
    if (start.length + segment.length > length) break
    start += segment
  }
  return start.trimEnd()
}

const FIRST_THAT_STAYS = ORDER.get("replies") ?? 0
const rank = ({ id }: Group): number => ORDER.get(id) ?? FIRST_THAT_STAYS - 0.5

type Reader = ReturnType<typeof messageReader>

function sendersOf(
  group: Group,
  from: number,
  count: number,
  read: Reader
): { all: number; page: CoreApiCatchUpSender[] } {
  const senders = new Map<string, InboxMessage[]>()
  for (const message of group.messages) {
    const address = addressOf(message)
    const known = senders.get(address)
    if (known === undefined) senders.set(address, [message])
    else known.push(message)
  }
  const page = [...senders]
    .sort(
      ([a, x], [b, y]) => y.length - x.length || (a < b ? -1 : a > b ? 1 : 0)
    )
    .slice(from, from + count)
    .map(([address, messages]): CoreApiCatchUpSender => {
      const [newest] = messages
      const mail = messages.find((message) => message.mail !== undefined)?.mail
      return {
        address,
        name:
          mail === undefined
            ? null
            : read.party({ sha256: mail.sha256, sender: mail.sender }).name,
        count: messages.length,
        group: group.id,
        why:
          (newest === undefined ? undefined : group.why.get(newest)) ??
          "unsure",
      }
    })
  return { all: senders.size, page }
}

/** What is shown of a message. One that is not indexed has no subject, and nothing to open. */
const example = (message: InboxMessage): CoreApiCatchUpMessages["messages"] =>
  message.mail === undefined
    ? []
    : [
        {
          documentId: message.mail.sha256,
          from: addressOf(message),
          subject: message.mail.subject.slice(0, MAX_SUBJECT) || null,
          date: dateOf(message),
        },
      ]

export function describeGroup(
  db: DatabaseSync,
  group: Group
): CoreApiCatchUpGroup {
  const { all, page } = sendersOf(
    group,
    0,
    TOP_SENDERS,
    messageReader(db, null)
  )
  return {
    id: group.id,
    name: group.name,
    kind: group.kind,
    count: group.messages.length,
    unread: group.messages.filter(({ unread }) => unread).length,
    on: group.on,
    change: group.change,
    guessed: [...group.why.values()].filter((why) => why === "model").length,
    senders: page,
    senderCount: all,
    examples: group.messages.flatMap(example).slice(0, EXAMPLES),
    digest: group.digest,
  }
}

/** A group's senders, most mail first, or with a sender the mail from it, newest first. */
export function groupPage(
  db: DatabaseSync,
  group: Group,
  { sender, offset }: { sender: string | null; offset: number }
): CoreApiCatchUpMessages {
  const next = (all: number): number | null =>
    offset + PAGE < all ? offset + PAGE : null
  if (sender === null) {
    const { all, page } = sendersOf(
      group,
      offset,
      PAGE,
      messageReader(db, null)
    )
    return { senders: page, messages: [], next: next(all) }
  }
  const wanted = sender.trim().toLowerCase()
  const messages = group.messages
    .filter((message) => addressOf(message) === wanted)
    .flatMap(example)
  return {
    senders: [],
    messages: messages.slice(offset, offset + PAGE),
    next: next(messages.length),
  }
}
