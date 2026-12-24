import { foldText } from "@eido/schemas"
import type {
  AccessMatch,
  AccessTopicMatches,
  GateAccessRules,
} from "@eido/schemas"

// Which of the owner's groups one item belongs to (ADR 0023). A person or company is a fact: an
// address, a domain or a phone number. A topic is the local model's guess, and one it did not
// judge counts as a guess too weak to open anything and strong enough to close.

/** Between the sure a topic needs to close and the one it needs to open. */
export const UNJUDGED_SURE = 55

export type PlaceFacts = {
  /** Mail addresses. One in angle brackets counts as what the brackets hold. */
  addresses: readonly string[]
  /** Phone numbers, or the mail address of a chat account. */
  handles: readonly string[]
}

const NO_FACTS: PlaceFacts = { addresses: [], handles: [] }
export const NO_MATCHES: AccessTopicMatches = { topics: [], unjudged: [] }

const plain = (text: string): string => foldText(text).trim().toLowerCase()

function plainMail(text: string): string {
  const folded = plain(text)
  const open = folded.lastIndexOf("<")
  const close = folded.indexOf(">", open)
  return open >= 0 && close > open ? folded.slice(open + 1, close) : folded
}

/** The digits of a phone number, without the one that starts a long North American one. */
function phoneDigits(text: string): string | undefined {
  if (!/^[+()\d\s.-]+$/.test(text)) return undefined
  const digits = text.replace(/\D/g, "")
  if (digits.length < 3) return undefined
  return digits.length === 11 && digits.startsWith("1")
    ? digits.slice(1)
    : digits
}

function matches(entry: string, mails: readonly string[], phones: string[]) {
  // A domain may be written as `@example.com`.
  const wanted = plain(entry).replace(/^@/, "")
  if (wanted === "") return false
  if (wanted.includes("@")) return mails.includes(wanted)
  const phone = phoneDigits(wanted)
  if (phone !== undefined) return phones.includes(phone)
  return mails.some((mail) => {
    const domain = mail.slice(mail.lastIndexOf("@") + 1)
    return domain === wanted || domain.endsWith(`.${wanted}`)
  })
}

/**
 * The groups an item is in, each with how sure eido is: 100 for a person or a company. Where two
 * layers define one group, the first, which the owner signed, says who is in it.
 */
export function groupsOf(
  layers: readonly GateAccessRules[],
  { addresses, handles }: PlaceFacts = NO_FACTS,
  topicMatches: AccessTopicMatches = NO_MATCHES
): AccessMatch[] {
  const mails = [...addresses, ...handles]
    .map(plainMail)
    .filter((mail) => mail.includes("@"))
  const phones = handles.flatMap((handle) => phoneDigits(plain(handle)) ?? [])
  const found = new Map<string, AccessMatch[]>()
  for (const group of layers.flatMap((layer) => layer.groups)) {
    if (found.has(group.id)) continue
    if (group.kind !== "topic") {
      const inIt = group.match.some((entry) => matches(entry, mails, phones))
      found.set(group.id, inIt ? [{ id: group.id, sure: 100 }] : [])
      continue
    }
    const judged = topicMatches.unjudged.includes(group.id)
      ? []
      : topicMatches.topics.filter((topic) => topic.group === group.id)
    found.set(
      group.id,
      judged.length === 0
        ? [{ id: group.id, sure: UNJUDGED_SURE }]
        : judged.map(({ sure }) => ({ id: group.id, sure }))
    )
  }
  return [...found.values()].flat()
}
