import type {
  AccessTopicMatches,
  GateAccessGroup,
  GateAccessRules,
} from "../generated/types"
import { isMailProvider } from "./domains"
import { foldText } from "./mask"

// Which of the owner's people, companies, kinds of sender and topics an item belongs to
// (ADR 0023). Gate and core both call this before `decide`, so neither can match an address the
// other would not. A person or company is matched exactly, on what the item itself says. A kind of
// sender is a fact eido holds. A topic is a guess the model on the Mac made.

/** A group an item is in. */
export type AccessMatch = {
  /** A group's id. */
  id: string
  /** How sure eido is, 0 to 100. A person or company who sent it is 100. */
  sure: number
}

/**
 * Who an item is from and with, as facts. Anyone can write a mail, copy someone in on it, or start a
 * group chat, so only whoever eido is sure an item is from may open it.
 */
export type AccessFacts = {
  /**
   * The mail address an item is from, or for mail the owner sent, those it is to. One in angle
   * brackets counts as what the brackets hold.
   */
  addresses?: readonly string[]
  /** The phone number a chat is with, or the mail address of a chat account. */
  handles?: readonly string[]
  /**
   * Everyone else on it, by mail address or number: copied in, named to answer to, in the same
   * group chat, or a sender nobody can vouch for. They only ever close.
   */
  others?: readonly string[]
  /** The kinds of sender whoever sent it is, by id. Left out when eido cannot tell. */
  senderKinds?: readonly string[]
}

/**
 * How sure something counts that nobody can vouch for: a topic or a kind of sender nobody judged,
 * or someone on an item who did not send it. Enough to close something, never enough to open it.
 */
export const TOPIC_UNJUDGED = 55

const fold = (text: string) =>
  foldText(text)
    .replace(/[\p{Cc}\s]/gu, "")
    .toLowerCase()

const LABELS =
  /^(?=.{4,253}$)(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}-]{2,63}$/u

const IN_ASCII = /^[a-z0-9.-]*$/

/**
 * A mail domain in the one form that two spellings of it share: a name in other letters is written
 * as mail servers write it (`xn--…`). Undefined for what is no domain.
 */
function domainOf(text: string): string | undefined {
  if (!LABELS.test(text)) return undefined
  if (IN_ASCII.test(text)) return text
  try {
    return new URL(`http://${text}`).hostname
  } catch {
    // Letters that no domain can have: it is the same as itself only.
    return text
  }
}

/** The bare address: of `Name <address>`, what the angle brackets hold, never the name. */
function addressOf(text: string): string | undefined {
  const bare = fold(/<([^<>]*)>\s*$/.exec(text)?.[1] ?? text)
  const at = bare.lastIndexOf("@")
  if (at <= 0) return undefined
  const domain = domainOf(bare.slice(at + 1).replace(/\.$/, ""))
  return domain === undefined ? undefined : `${bare.slice(0, at)}@${domain}`
}

const PHONE = /^\+?[\d\s().\-/]+$/

/** A number in full, digits only. Ten digits with no country code are a North American number. */
function phoneOf(text: string): string | undefined {
  const plain = text.normalize("NFKC").trim()
  if (!PHONE.test(plain)) return undefined
  const digits = plain.replace(/\D/g, "")
  if (plain.startsWith("+")) return digits.length >= 7 ? digits : undefined
  if (digits.startsWith("00") && digits.length >= 9) return digits.slice(2)
  if (digits.length === 10) return `1${digits}`
  return digits.length >= 3 ? digits : undefined
}

/**
 * An address, a number or a domain in the one form that two of them are compared in. A number whose
 * country is known or taken for granted starts with "+", so it still reads as the same one.
 */
export function foldPlace(text: string): string {
  const phone = phoneOf(text)
  if (phone === undefined) return addressOf(text) ?? fold(text)
  return phone.length > SHORT_CODE ? `+${phone}` : phone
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
  const domain = domainOf(plain)
  return domain === undefined ? undefined : { domain }
}

type Entries = Record<"addresses" | "domains" | "phones", ReadonlySet<string>>

/** Each group's entries as they are compared, read once: an item is matched against all of them. */
const read = new WeakMap<GateAccessGroup["match"], Entries>()

function entriesOf({ match }: GateAccessGroup): Entries {
  const known = read.get(match)
  if (known !== undefined) return known
  const addresses = new Set<string>()
  const domains = new Set<string>()
  const phones = new Set<string>()
  for (const text of match) {
    const entry = matchEntry(text)
    if (entry === undefined) continue
    if ("phone" in entry) phones.add(entry.phone)
    else if ("address" in entry) addresses.add(entry.address)
    else domains.add(entry.domain)
  }
  const entries = { addresses, domains, phones }
  read.set(match, entries)
  return entries
}

/**
 * Whether an entry is a mail provider's whole domain. Whoever opens a mailbox there picks what they
 * are called, so it cannot say who someone is.
 */
export function isProviderEntry(text: string): boolean {
  const entry = matchEntry(text)
  return (
    entry !== undefined && "domain" in entry && isMailProvider(entry.domain)
  )
}

/** Whether everyone the entry `a` matches is matched by `b` too. */
export function entryWithin(a: string, b: string): boolean {
  const [one, other] = [matchEntry(a), matchEntry(b)]
  if (one === undefined || other === undefined) return false
  if ("phone" in other) return "phone" in one && one.phone === other.phone
  if ("address" in other)
    return "address" in one && one.address === other.address
  const wider = new Set([other.domain])
  return "address" in one
    ? isAt(wider, one.address)
    : "domain" in one && isAt(wider, one.domain)
}

/** The most digits of a short code, which has no country code to leave out. */
const SHORT_CODE = 6

/**
 * Whether an entry is a phone number as it is dialled inside one country. eido does not know which
 * country that is, and a text names the number in full, so such an entry would match nobody, or
 * somebody else.
 */
export function lacksCountryCode(entry: string): boolean {
  const plain = entry.normalize("NFKC").trim()
  const digits = plain.replace(/\D/g, "")
  return (
    PHONE.test(plain) && !/^(?:\+|00)/.test(plain) && digits.length > SHORT_CODE
  )
}

type People = { addresses: readonly string[]; phones: ReadonlySet<string> }

const peopleOf = (
  addresses: readonly string[],
  handles: readonly string[]
): People => ({
  addresses: [...addresses, ...handles].flatMap(
    (text) => addressOf(text) ?? []
  ),
  phones: new Set(handles.flatMap((text) => phoneOf(text) ?? [])),
})

/** `name+tag@` reaches the same mailbox as `name@`. */
function withoutTag(address: string): string {
  const tag = address.indexOf("+")
  return tag === -1
    ? address
    : address.slice(0, tag) + address.slice(address.lastIndexOf("@"))
}

/** Whether an address is at one of these domains, or at a part of one. */
function isAt(domains: ReadonlySet<string>, address: string): boolean {
  let rest = address.slice(address.lastIndexOf("@") + 1)
  for (;;) {
    if (domains.has(rest)) return true
    const dot = rest.indexOf(".")
    if (dot === -1) return false
    rest = rest.slice(dot + 1)
  }
}

function belongs(group: GateAccessGroup, people: People): boolean {
  const { addresses, domains, phones } = entriesOf(group)
  return (
    people.addresses.some(
      (address) =>
        addresses.has(address) || (domains.size > 0 && isAt(domains, address))
    ) || [...people.phones].some((phone) => phones.has(phone))
  )
}

/**
 * Every group in the rules that an item belongs to, for `decide`. A group of whoever sent it is
 * certain. One of anybody else on it only closes, and so does one that names the plain form of a
 * tagged address: what `name@` was given is not given to `name+tag@`. Where two layers define one
 * group, the first, which the owner signed, says who is in it. A topic the model did not answer
 * for, or was not asked about, counts as one it could not judge.
 */
export function groupsOf(
  layers: readonly GateAccessRules[],
  facts: AccessFacts,
  topics?: AccessTopicMatches
): AccessMatch[] {
  const from = peopleOf(facts.addresses ?? [], facts.handles ?? [])
  const others = facts.others ?? []
  const named = peopleOf(others, others)
  const rest: People = {
    phones: named.phones,
    addresses: [
      ...named.addresses,
      ...[...from.addresses, ...named.addresses].map(withoutTag),
    ],
  }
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
      found.set(
        group.id,
        belongs(group, from)
          ? 100
          : belongs(group, rest)
            ? TOPIC_UNJUDGED
            : undefined
      )
  }
  return [...found].flatMap(([id, sure]) =>
    sure === undefined ? [] : [{ id, sure }]
  )
}
