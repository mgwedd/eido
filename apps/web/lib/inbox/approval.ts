// What an approval of `email.sort` says, read from the payload the passkey signs.
import {
  validateIntent,
  type EmailSortIntent,
  type GateMailSortStatus,
} from "@eido/schemas"
import { tidy } from "@/lib/inbox/change"
import type { Counted } from "@/lib/inbox/words"

export type SortGroup = EmailSortIntent["args"]["groups"][number]

/** One mail account's part of an approval. */
export type SortApproval = {
  intentId: string
  connector: string
  count: number
  groups: SortGroup[]
}

/** The intent in a stored payload, or undefined when it is no email.sort or its counts disagree. */
export function readSort(payload: string): EmailSortIntent | undefined {
  let json: unknown
  try {
    json = JSON.parse(payload)
  } catch {
    return undefined
  }
  const parsed = validateIntent(json)
  if (!parsed.ok || parsed.value.kind !== "email.sort") return undefined
  const { args } = parsed.value
  const sum = args.groups.reduce((total, group) => total + group.count, 0)
  return sum === args.count ? parsed.value : undefined
}

export function sortApproval(prepared: {
  intentId: string
  payload: string
}): SortApproval | undefined {
  const intent = readSort(prepared.payload)
  return (
    intent && {
      intentId: prepared.intentId,
      connector: intent.connector,
      count: intent.args.count,
      groups: intent.args.groups,
    }
  )
}

/** The same, for a batch that already waited when the card opened. */
export const waitingApproval = (status: GateMailSortStatus): SortApproval => ({
  intentId: status.intentId,
  connector: status.connector,
  count: status.total,
  groups: status.groups.map(({ name, count, change }) => ({
    name,
    count,
    change,
  })),
})

type Named = Counted & { name: string }

const byGroup = (groups: readonly Named[]): string => {
  const sums = new Map<string, number>()
  for (const { name, count, change } of groups) {
    const key = JSON.stringify([name, tidy(change)])
    sums.set(key, (sums.get(key) ?? 0) + count)
  }
  return JSON.stringify([...sums].sort(([a], [b]) => (a < b ? -1 : 1)))
}

/**
 * Whether the approvals together do exactly what the groups on screen say: the same groups, each
 * with the same change and the same number of messages, over all accounts.
 */
export const coversExactly = (
  approvals: readonly SortApproval[],
  shown: readonly Named[]
): boolean =>
  byGroup(approvals.flatMap(({ groups }) => groups)) === byGroup(shown)

/** Whether what is about to be signed is, account by account, what the approval on screen says. */
export const sameApprovals = (
  approvals: readonly SortApproval[],
  shown: readonly SortApproval[]
): boolean =>
  approvals.length === shown.length &&
  approvals.every((approval) => {
    const other = shown.find(({ intentId }) => intentId === approval.intentId)
    return (
      other !== undefined &&
      other.connector === approval.connector &&
      coversExactly([approval], other.groups)
    )
  })
