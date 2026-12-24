import type {
  AccessTopicMatches,
  GateAccessGroup,
  GateAccessRules,
} from "../generated/types"
import type { AccessMatch } from "./decide"
import { foldText } from "./mask"

// Which of the owner's people, companies, kinds of sender and topics an item belongs to
// (ADR 0023). Gate and core both call this before `decide`, so neither can match an address the
// other would not. A person or company is matched exactly, on what the item itself says. A kind of
// sender is a fact eido holds. A topic is a guess the model on the Mac made.

/** Who an item is from and with, as facts. */
export type AccessFacts = {
  /** Mail addresses. One in angle brackets counts as what the brackets hold. */
  addresses?: readonly string[]
  /** Phone numbers, or the mail address of a chat account. */
  handles?: readonly string[]
  /** The kinds of sender whoever sent it is, by id. Left out when eido cannot tell. */
  senderKinds?: readonly string[]
}

/**
 * How sure something nobody judged counts, a topic or a kind of sender: enough to close something,
 * never enough to open it.
 */
export const TOPIC_UNJUDGED = 55

const fold = (text: string) =>
  foldText(text)
    .replace(/[\p{Cc}\s]/gu, "")
    .toLowerCase()

const LABELS =
  /^(?=.{4,253}$)(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}-]{2,63}$/u

/** The bare address: of `Name <address>`, what the angle brackets hold, never the name. */
function addressOf(text: string): string | undefined {
  const bare = fold(/<([^<>]*)>\s*$/.exec(text)?.[1] ?? text)
  const at = bare.lastIndexOf("@")
  const domain = bare.slice(at + 1).replace(/\.$/, "")
  return at > 0 && LABELS.test(domain)
    ? `${bare.slice(0, at)}@${domain}`
    : undefined
}

/** A number in full, digits only. Ten digits with no country code are a North American number. */
function phoneOf(text: string): string | undefined {
  const plain = text.normalize("NFKC").trim()
  if (!/^\+?[\d\s().\-/]+$/.test(plain)) return undefined
  const digits = plain.replace(/\D/g, "")
  if (plain.startsWith("+")) return digits.length >= 7 ? digits : undefined
  if (digits.startsWith("00") && digits.length >= 9) return digits.slice(2)
  if (digits.length === 10) return `1${digits}`
  return digits.length >= 3 ? digits : undefined
}

type Entry = { address: string } | { domain: string } | { phone: string }

/** What one entry of a group stands for; undefined when it can match nothing. */
export function matchEntry(text: string): Entry | undefined {
  const phone = phoneOf(text)
  if (phone !== undefined) return { phone }
  const plain = fold(text).replace(/^@/, "")
  if (plain.includes("@")) {
    const address = addressOf(plain)
    return address === undefined ? undefined : { address }
  }
  return LABELS.test(plain) ? { domain: plain } : undefined
}

function belongs(
  group: GateAccessGroup,
  addresses: readonly string[],
  phones: ReadonlySet<string>
): boolean {
  return group.match.some((text) => {
    const entry = matchEntry(text)
    if (entry === undefined) return false
    if ("phone" in entry) return phones.has(entry.phone)
    if ("address" in entry) return addresses.includes(entry.address)
    return addresses.some(
      (address) =>
        address.endsWith(`@${entry.domain}`) ||
        address.endsWith(`.${entry.domain}`)
    )
  })
}

/**
 * Every group in the rules that an item belongs to, for `decide`. Where two layers define one
 * group, the first, which the owner signed, says who is in it. A topic the model did not answer
 * for, or was not asked about, counts as one it could not judge.
 */
export function groupsOf(
  layers: readonly GateAccessRules[],
  facts: AccessFacts,
  topics?: AccessTopicMatches
): AccessMatch[] {
  const handles = facts.handles ?? []
  const addresses = [...(facts.addresses ?? []), ...handles].flatMap(
    (text) => addressOf(text) ?? []
  )
  const phones = new Set(handles.flatMap((text) => phoneOf(text) ?? []))
  const judged = new Map(
    topics?.topics.map((topic) => [topic.group, topic.sure] as const)
  )
  for (const id of topics?.unjudged ?? []) judged.delete(id)
  const found = new Map<string, number | undefined>()
  for (const group of layers.flatMap((layer) => layer.groups)) {
    if (found.has(group.id)) continue
    if (group.kind === "topic")
      found.set(group.id, judged.get(group.id) ?? TOPIC_UNJUDGED)
    else if (group.kind === "sender")
      found.set(
        group.id,
        facts.senderKinds === undefined
          ? TOPIC_UNJUDGED
          : group.match.some((kind) => facts.senderKinds?.includes(kind))
            ? 100
            : undefined
      )
    else
      found.set(group.id, belongs(group, addresses, phones) ? 100 : undefined)
  }
  return [...found].flatMap(([id, sure]) =>
    sure === undefined ? [] : [{ id, sure }]
  )
}
