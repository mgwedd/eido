import type { AccessTopicMatches, GateAccessRules } from "../generated/types"
import type { AccessMatch } from "./decide"
import { foldText } from "./mask"

// Which of the owner's people, companies and topics an item belongs to (ADR 0023). Gate and core
// both call this before `decide`, so neither can match an address the other would not.

/** How sure an unjudged topic counts: enough to close something, never enough to open it. */
export const TOPIC_UNJUDGED = 55

/** A whole phone number has at least this many digits without its country code. */
const PHONE_DIGITS = 10

const fold = (text: string): string => foldText(text).trim().toLowerCase()

function phone(text: string): string | undefined {
  if (!/^\+?[\d\s().-]+$/u.test(text)) return undefined
  const digits = text.replace(/\D/gu, "")
  return digits === "" ? undefined : digits
}

/** Whether one of a group's entries (an address, a domain or a phone number) covers an address. */
function covers(entry: string, address: string): boolean {
  const wanted = phone(entry)
  const digits = phone(address)
  if (wanted !== undefined || digits !== undefined) {
    if (wanted === undefined || digits === undefined) return false
    if (wanted === digits) return true
    // One of the two may be written without its country code.
    const short = Math.min(wanted.length, digits.length)
    return (
      short >= PHONE_DIGITS &&
      (wanted.endsWith(digits) || digits.endsWith(wanted))
    )
  }
  if (entry.lastIndexOf("@") > 0) return entry === address
  const domain = entry.replace(/^@/u, "")
  const of = address.slice(address.lastIndexOf("@") + 1)
  return domain !== "" && (of === domain || of.endsWith(`.${domain}`))
}

/**
 * The groups an item is in, for `decide`. `addresses` is everyone on it, as mail addresses and
 * phone numbers. A topic that `matches` does not mention was not judged, so it counts as one that
 * could not be: it can take access away and never give any.
 */
export function groupsOf(
  layers: readonly GateAccessRules[],
  addresses: readonly string[],
  matches: AccessTopicMatches
): AccessMatch[] {
  const people = addresses.map(fold).filter((address) => address !== "")
  const sure = new Map(
    matches.topics.map((topic) => [topic.group, topic.sure] as const)
  )
  for (const id of matches.unjudged) sure.delete(id)
  const found = new Map<string, number>()
  for (const layer of layers)
    for (const group of layer.groups) {
      if (group.kind === "topic")
        found.set(group.id, sure.get(group.id) ?? TOPIC_UNJUDGED)
      else if (
        group.match.some((entry) =>
          people.some((address) => covers(fold(entry), address))
        )
      )
        found.set(group.id, 100)
    }
  return [...found].map(([id, how]) => ({ id, sure: how }))
}
