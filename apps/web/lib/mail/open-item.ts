import type {
  CoreApiMailList,
  CoreApiMailRow,
  CoreApiMailSender,
} from "@eido/schemas"

/** What the detail pane shows, by the group of the list it came from. */
export type OpenItem =
  | { group: "reply"; reply: CoreApiMailList["needsReply"][number] }
  | { group: "deadline"; deadline: CoreApiMailList["deadlines"][number] }
  | { group: "row"; row: CoreApiMailRow }
  | { group: "sender"; sender: CoreApiMailSender }
  /** An address whose thread the list does not hold. */
  | { group: "doc"; documentId: string }

export function itemDoc(item: OpenItem): string {
  switch (item.group) {
    case "reply":
      return item.reply.row.documentId
    case "deadline":
      return item.deadline.row.documentId
    case "row":
      return item.row.documentId
    case "sender":
      return item.sender.newest.documentId
    case "doc":
      return item.documentId
  }
}

/** Two items with one key are one pane, so what the owner typed in it stays. */
export function itemKey(item: OpenItem): string {
  if (item.group === "reply") return `reply:${item.reply.obligationId}`
  if (item.group === "deadline") return `deadline:${item.deadline.obligationId}`
  return `thread:${itemDoc(item)}`
}

/** Everything the list can open, in its order. */
function listed(list: CoreApiMailList): OpenItem[] {
  return [
    ...list.needsReply.map((reply) => ({ group: "reply", reply }) as const),
    ...list.people.map((row) => ({ group: "row", row }) as const),
    ...list.deadlines.map(
      (deadline) => ({ group: "deadline", deadline }) as const
    ),
    ...[...list.others, ...list.notImportant].map(
      (sender) => ({ group: "sender", sender }) as const
    ),
  ]
}

/**
 * The item for the address: the one with that document, else the bare thread. With no document
 * named, the first in the list.
 */
export function openItem(
  list: CoreApiMailList | null,
  doc: string | null
): OpenItem | null {
  const items = list === null ? [] : listed(list)
  if (doc === null) return items[0] ?? null
  return (
    items.find((item) => itemDoc(item) === doc) ?? {
      group: "doc",
      documentId: doc,
    }
  )
}
