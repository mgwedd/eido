import type {
  AccessMatch,
  AccessTopicMatches,
  GateAccessGroup,
  GateAccessRules,
} from "@eido/schemas"

// Which people, companies and topics an item belongs to (ADR 0023). A person or company is
// matched exactly, on what the item itself says: an address, a domain or a phone number. A topic
// is a guess the model on the Mac made.

/** Who is on an item: mail addresses, and the numbers or addresses texts are sent from. */
export type AccessPeople = {
  addresses: readonly string[]
  handles?: readonly string[]
}

const fold = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}\s]/gu, "")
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

/** Between `TOPIC_CLOSES` and `TOPIC_OPENS`: a topic nobody judged can take away, never open. */
const UNJUDGED = 55

/**
 * Every group in the rules that an item belongs to, for `decide`. A topic the model did not answer
 * for, or was not asked about, counts as one it could not judge.
 */
export function groupsOf(
  layers: readonly GateAccessRules[],
  people: AccessPeople,
  topics?: AccessTopicMatches
): AccessMatch[] {
  const handles = people.handles ?? []
  const addresses = [...people.addresses, ...handles].flatMap(
    (text) => addressOf(text) ?? []
  )
  const phones = new Set(handles.flatMap((text) => phoneOf(text) ?? []))
  const found = new Map<string, number>()
  for (const group of layers.flatMap((layer) => layer.groups)) {
    if (group.kind !== "topic") {
      if (belongs(group, addresses, phones)) found.set(group.id, 100)
      continue
    }
    const judged = topics?.topics.find((topic) => topic.group === group.id)
    found.set(
      group.id,
      judged === undefined || topics?.unjudged.includes(group.id) === true
        ? UNJUDGED
        : judged.sure
    )
  }
  return [...found].map(([id, sure]) => ({ id, sure }))
}
