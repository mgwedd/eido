// The sorted inbox as the card shows it: what an edit does to it, and what changed when core read
// it again.
import type {
  CoreApiCatchUp,
  CoreApiCatchUpGroup,
  CoreApiCatchUpUpdate,
} from "@eido/schemas"
import { sameChange } from "@/lib/inbox/change"
import { changeWords, count, quoted } from "@/lib/inbox/words"

/** Groups that hold mail the owner most likely wants to keep in sight. Clear leaves them out. */
const KEPT: ReadonlySet<CoreApiCatchUpGroup["kind"]> = new Set([
  "people",
  "replies",
  "dates",
  "starred",
  "unsure",
  "suspicious",
  "recent",
])

export const isKept = (group: CoreApiCatchUpGroup): boolean =>
  KEPT.has(group.kind)

/**
 * Whether a sender can be moved out of the group into one that is cleared. The other kept groups
 * go by the message (a star, a date, an owed reply), not by who sent it.
 */
export const sendersMove = (group: CoreApiCatchUpGroup): boolean =>
  group.kind === "people" || group.kind === "unsure"

export const inboxTotal = (data: CoreApiCatchUp): number =>
  data.accounts.reduce((sum, account) => sum + account.inbox, 0)

export const included = (
  groups: readonly CoreApiCatchUpGroup[]
): CoreApiCatchUpGroup[] =>
  groups.filter((group) => group.on && group.count > 0)

function moveSender(
  groups: readonly CoreApiCatchUpGroup[],
  address: string,
  to: string | null
): CoreApiCatchUpGroup[] {
  const from = groups.find((group) =>
    group.senders.some((sender) => sender.address === address)
  )
  const sender = from?.senders.find((s) => s.address === address)
  if (from === undefined || sender === undefined) return [...groups]
  return groups.map((group) => {
    if (group.id === from.id)
      return {
        ...group,
        count: Math.max(0, group.count - sender.count),
        senderCount: Math.max(0, group.senderCount - 1),
        senders: group.senders.filter((s) => s.address !== address),
      }
    if (group.id === to)
      return {
        ...group,
        count: group.count + sender.count,
        senderCount: group.senderCount + 1,
      }
    return group
  })
}

/** What the card shows at once for an edit, until core answers with its own numbers. */
export function applyUpdate(
  data: CoreApiCatchUp,
  { group: edit, sender }: CoreApiCatchUpUpdate
): CoreApiCatchUp {
  if (sender !== undefined)
    return {
      ...data,
      groups: moveSender(data.groups, sender.address, sender.to),
    }
  if (edit === undefined) return data
  return {
    ...data,
    groups: data.groups.map((group) =>
      group.id === edit.id
        ? {
            ...group,
            name: edit.name ?? group.name,
            on: edit.on ?? group.on,
            change: edit.change ?? group.change,
          }
        : group
    ),
  }
}

/** What differs, in what Clear covers, between the inbox the owner looked at and the one read now. */
export function differences(
  before: CoreApiCatchUp,
  after: CoreApiCatchUp
): string[] {
  const shown = included(before.groups)
  const now = included(after.groups)
  const lines: string[] = []
  for (const was of shown) {
    const is = now.find((group) => group.id === was.id)
    if (is === undefined) {
      lines.push(`${quoted(was.name)}: no longer included`)
      continue
    }
    if (is.count !== was.count)
      lines.push(
        `${quoted(was.name)}: ${count(is.count)}, was ${count(was.count)}`
      )
    if (!sameChange(is.change, was.change))
      lines.push(`${quoted(was.name)}: now ${changeWords(is.change)}`)
  }
  for (const is of now)
    if (!shown.some((group) => group.id === is.id))
      lines.push(`${quoted(is.name)}: ${count(is.count)}, new`)
  return lines
}
