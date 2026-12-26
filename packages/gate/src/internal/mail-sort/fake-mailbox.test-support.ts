import type { MailSortChange } from "@eido/schemas"
import { MailSortRefused, MailSortUnreachable } from "./types"
import type { MailSorter, SortBefore, SortItem, SortOutcome } from "./types"

// A made-up mailbox and a sorter over it, for the tests of the runner. It behaves as a real one
// does at the edges the runner cares about: it changes messages one after another, so a
// connection can be lost between any two of them, and it counts every change it makes.

export type FakeMessage = {
  from: string
  unread: boolean
  starred: boolean
  labels: Set<string>
  /** "inbox", "archive" or a folder's name. */
  place: string
}

/** Where a call is when `at` is asked what happens next. */
export type Step =
  | "prepare"
  /** Nothing was read or changed yet. */
  | "apply"
  /** The journal is written and nothing is changed yet. */
  | "journalled"
  /** One more message was changed. */
  | "changed"
  /** Everything is changed and the answer is on its way. */
  | "applied"
  | "undo"
  /** One more message left the inbox, so that its label can come off on the way back. */
  | "set_aside"
  | "put_back"
  | "undone"

export type FakeMailbox = {
  messages: Map<string, FakeMessage>
  sorter: MailSorter
  /**
   * Called at every step of every call; what it throws, or never resolves, is what the connection
   * does. Tests replace it.
   */
  at: (step: Step) => void | Promise<void>
  /** Message ids the mailbox answers NO to, whenever they are part of a change. */
  refuses: Set<string>
  /** Message ids that take a label and a read mark, and then the mailbox will not move. */
  stays: Set<string>
  /** How often each message was changed, and put back. */
  changes: Map<string, number>
  putBacks: Map<string, number>
  /** The ids of each `apply` and `undo` call, in order. */
  calls: { apply: string[][]; undo: string[][] }
  prepared: MailSortChange[]
  closed: number
  /** The most calls that were ever under way at once. */
  busiest: number
}

export const lost = () => {
  throw new MailSortUnreachable("the connection was lost")
}
export const never = () => new Promise<void>(() => undefined)

const target = (change: MailSortChange): string =>
  change.to === "folder" ? (change.folder ?? "") : change.to

export function fakeMailbox(
  connector: string,
  chunk: number,
  messages: ReadonlyMap<string, FakeMessage>
): FakeMailbox {
  let under = 0
  const during = async <T>(work: () => Promise<T>): Promise<T> => {
    under++
    box.busiest = Math.max(box.busiest, under)
    try {
      return await work()
    } finally {
      under--
    }
  }
  const count = (counts: Map<string, number>, id: string) =>
    counts.set(id, (counts.get(id) ?? 0) + 1)

  const inPlace = (message: FakeMessage, change: MailSortChange): boolean =>
    (change.to === "stay" || message.place === target(change)) &&
    (change.label === undefined || message.labels.has(change.label)) &&
    (!change.read || !message.unread)

  function look(
    item: SortItem,
    change: MailSortChange
  ): SortOutcome | FakeMessage {
    const { id } = item
    const message = box.messages.get(id)
    if (message === undefined) return { id, done: false, reason: "gone" }
    if (message.from !== item.from)
      return { id, done: false, reason: "sender_changed" }
    if (item.claimed !== undefined && inPlace(message, change))
      return { id, done: true, before: item.claimed }
    if (message.place !== "inbox") return { id, done: false, reason: "moved" }
    if (message.starred && item.starred !== true)
      return { id, done: false, reason: "starred" }
    return message
  }

  const box: FakeMailbox = {
    messages: new Map(
      [...messages].map(([id, message]) => [
        id,
        { ...message, labels: new Set(message.labels) },
      ])
    ),
    at: () => undefined,
    refuses: new Set(),
    stays: new Set(),
    changes: new Map(),
    putBacks: new Map(),
    calls: { apply: [], undo: [] },
    prepared: [],
    closed: 0,
    busiest: 0,
    sorter: {
      connector,
      chunk,
      prepare: (change) =>
        during(async () => {
          await box.at("prepare")
          box.prepared.push(change)
        }),
      apply: (items, change, journal) =>
        during(async () => {
          box.calls.apply.push(items.map((item) => item.id))
          await box.at("apply")
          const outcomes: SortOutcome[] = []
          const todo: {
            id: string
            message: FakeMessage
            before: SortBefore
          }[] = []
          for (const item of items) {
            const seen = look(item, change)
            if ("id" in seen) outcomes.push(seen)
            else
              todo.push({
                id: item.id,
                message: seen,
                before: item.claimed ?? {
                  unread: change.read && seen.unread,
                  labelled:
                    change.label !== undefined &&
                    !seen.labels.has(change.label),
                  left: change.to !== "stay",
                },
              })
          }
          if (todo.length > 0) {
            journal(new Map(todo.map(({ id, before }) => [id, before])))
            await box.at("journalled")
            if (todo.some(({ id }) => box.refuses.has(id)))
              throw new MailSortRefused("NO")
            const held = todo.filter(({ id }) => box.stays.has(id))
            for (const { message } of held) {
              if (change.label !== undefined) message.labels.add(change.label)
              if (change.read) message.unread = false
            }
            if (held.length > 0)
              throw new MailSortRefused(
                "NO",
                new Map(
                  held
                    .filter(({ before }) => before.unread || before.labelled)
                    .map(({ id, before }) => [id, { ...before, left: false }])
                )
              )
          }
          for (const { id, message, before } of todo) {
            if (change.label !== undefined) message.labels.add(change.label)
            if (change.read) message.unread = false
            if (change.to !== "stay") message.place = target(change)
            count(box.changes, id)
            outcomes.push({ id, done: true, before })
            await box.at("changed")
          }
          await box.at("applied")
          return outcomes
        }),
      // As Proton does it: a label comes off a message in the inbox by way of the archive.
      undo: (items, change, journal) =>
        during(async () => {
          box.calls.undo.push(items.map((item) => item.id))
          await box.at("undo")
          const outcomes: SortOutcome[] = []
          if (items.some(({ id }) => box.refuses.has(id)))
            throw new MailSortRefused("NO")
          const labelled = (id: string) =>
            box.messages.get(id)?.labels.has(change.label ?? "") === true
          const around = items.filter(
            ({ id, from, before }) =>
              before.labelled &&
              labelled(id) &&
              box.messages.get(id)?.place === "inbox" &&
              box.messages.get(id)?.from === from
          )
          const aside = new Set(
            items.flatMap((item) => (item.aside === true ? [item.id] : []))
          )
          if (around.length > 0) journal(around.map(({ id }) => id))
          for (const { id } of around) {
            const message = box.messages.get(id)
            if (message !== undefined) message.place = "archive"
            aside.add(id)
            await box.at("set_aside")
          }
          for (const { id, from, before } of items) {
            const message = box.messages.get(id)
            const halfway =
              aside.has(id) && labelled(id) && message?.place === "archive"
            const now = halfway
              ? "archive"
              : before.left
                ? target(change)
                : "inbox"
            const back =
              message?.place === "inbox" &&
              (!before.unread || message.unread) &&
              (!before.labelled || !message.labels.has(change.label ?? ""))
            if (message === undefined || message.from !== from)
              outcomes.push({ id, done: false, reason: "gone" })
            else if (back) outcomes.push({ id, done: true, before })
            else if (message.place !== now)
              outcomes.push({ id, done: false, reason: "moved" })
            else {
              if (before.labelled) message.labels.delete(change.label ?? "")
              if (before.unread) message.unread = true
              message.place = "inbox"
              count(box.putBacks, id)
              outcomes.push({ id, done: true, before })
              await box.at("put_back")
            }
          }
          await box.at("undone")
          return outcomes
        }),
      close: () => {
        box.closed++
        return Promise.resolve()
      },
    },
  }
  return box
}

/** Everything that can be seen of a mailbox, to compare two of them. */
export const snapshot = (box: FakeMailbox): string =>
  JSON.stringify(
    [...box.messages].map(([id, message]) => [
      id,
      message.from,
      message.unread,
      message.starred,
      [...message.labels].sort(),
      message.place,
    ])
  )
