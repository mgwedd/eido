import type { DatabaseSync } from "node:sqlite"
import {
  findPrivate,
  foldText,
  isPersonalDomain,
  mentionsSecret,
  parseThing,
  PERSONAL_DOMAINS,
} from "@eido/schemas"
import type { Intent } from "@eido/schemas"
import { payloadHash } from "../canonical"
import { RESTORED_REASON } from "../control-db"
import { decideRecipient, EIDO } from "../decisions/places"
import type { StepRules } from "../decisions/places"
import { isDeterministicSensitive } from "../sensitivity"
import type { SensitivityConfig } from "../sensitivity"
import { ALTERED_DISCARDED, RESOLVED_NOT_HAPPENED } from "../settled-reasons"
import { intactIntent, intentIn, isIntact } from "../stored-intent"

// Which emails a remote assistant proposed may go without asking (ADR 0019, decision 9; ADR 0023).
// The owner's access rules say who it may write to unasked; the checks here are code, not settings,
// and each fails towards asking: an address, a domain or a text the gate is unsure about waits.

type EmailSend = Extract<Intent, { kind: "email.send" }>
type RecipientDomain = NonNullable<EmailSend["recipientDomains"]>[number]

/** Why an email went without asking; the audit row names it. */
export type EmailRule = "listed" | "known_address"

/** Why an email waits. Shown to the owner only: told to the assistant, it would say what to avoid. */
export type EmailHold =
  | "asks"
  | "listed_ask"
  | "topic_ask"
  | "personal"
  | "lookalike"
  | "first_domain"
  | "first_email"
  | "secret"
  | "link"
  | "sensitive_text"
  | "many_recipients"
  | "sent_before"
  | "turned_down"
  | "altered_record"
  | "daily_limit"
  | "hears_replies"
  | "steered"

export type EmailVerdict =
  { go: true; rule: EmailRule } | { go: false; hold: EmailHold }

/** The most emails that go without asking in any rolling day. */
export const EMAILS_UNASKED_PER_DAY = 10

/** An email to more people than this waits, whoever they are. */
export const MAX_UNASKED_RECIPIENTS = 5

/** How long an email whose record was altered makes eido ask about every other one. */
const ALTERED_RECORD_ASKS_MS = 30 * 86_400_000

const LOCAL = /^[a-z0-9_+=&'~-]+(?:\.[a-z0-9_+=&'~-]+)*$/i
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const TOP_LEVEL = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/

/** A plain ASCII domain in lower case with at least two labels; undefined for anything else. */
export function plainDomain(text: string): string | undefined {
  const domain = text.toLowerCase()
  const labels = domain.split(".")
  return domain.length <= 253 &&
    labels.length >= 2 &&
    labels.every((label) => LABEL.test(label)) &&
    TOP_LEVEL.test(labels.at(-1) ?? "")
    ? domain
    : undefined
}

/**
 * A bare `name@domain` address with its domain in lower case; undefined for anything else, so a
 * display name, a quoted name, a comment, a group or a routed address never reaches a header.
 */
export function plainAddress(text: string): string | undefined {
  const at = text.lastIndexOf("@")
  const local = text.slice(0, Math.max(at, 0))
  const domain = plainDomain(text.slice(at + 1))
  return at > 0 &&
    text.length <= 254 &&
    local.length <= 64 &&
    LOCAL.test(local) &&
    domain !== undefined
    ? `${local}@${domain}`
    : undefined
}

const domainOf = (address: string) =>
  address.slice(address.lastIndexOf("@") + 1)

/** The domain and every parent of it with at least two labels, the domain first. */
function withParents(domain: string): string[] {
  const labels = domain.split(".")
  return labels.slice(0, -1).map((_, index) => labels.slice(index).join("."))
}

/** Whether one inserted, dropped, changed or swapped character turns `a` into `b`. */
function oneSlipApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false
  let start = 0
  while (start < a.length && a[start] === b[start]) start += 1
  let end = 0
  while (
    end < Math.min(a.length, b.length) - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end += 1
  const left = a.slice(start, a.length - end)
  const right = b.slice(start, b.length - end)
  return (
    (left.length <= 1 && right.length <= 1) ||
    (left.length === 2 && left === [...right].reverse().join(""))
  )
}

/** "rn" for "m", "1" for "l" and the like, so names that look alike compare equal. */
const lookOf = (domain: string) =>
  domain
    .replaceAll("rn", "m")
    .replaceAll("vv", "w")
    .replaceAll("cl", "d")
    .replaceAll("0", "o")
    .replaceAll(/[1i]/g, "l")
    .replaceAll("5", "s")
    .replaceAll("-", "")

/** The one of `known` that a domain is easy to take for without being it. */
function lookedLike(
  domain: string,
  known: Iterable<string>
): string | undefined {
  for (const other of known)
    if (
      other !== domain &&
      other.length >= 6 &&
      (oneSlipApart(domain, other) || lookOf(domain) === lookOf(other))
    )
      return other
  return undefined
}

/** Every recipient of an email, in lower case, each once. */
function recipientsOf(args: EmailSend["args"]): string[] {
  return [
    ...new Set(
      [...args.to, ...(args.cc ?? []), ...(args.bcc ?? [])].map((address) =>
        address.toLowerCase()
      )
    ),
  ]
}

/**
 * The addresses the owner wrote to: the To of each new email that they approved with their passkey
 * and that eido sent. A copy, a reply or a forward adds none, since someone else may have picked
 * who gets those, and neither does an email that went under a rule, so none vouches for the next.
 * Nor does one whose writer named people by their stand-ins (ADR 0025): a later email of theirs to
 * the right address would go without asking, and say whom a stand-in stands for.
 */
export function approvedRecipients(db: DatabaseSync): ReadonlySet<string> {
  const rows = db
    .prepare(
      `SELECT payload_json, payload_hash FROM intents i
       WHERE i.kind = 'email.send' AND i.state = 'executed' AND i.tier = 'approval' AND i.wording IS NULL
         AND EXISTS (SELECT 1 FROM approvals a WHERE a.intent_id = i.id AND a.decision = 'approved' AND a.bundle_hash = i.payload_hash)`
    )
    .all()
  const known = new Set<string>()
  for (const row of rows) {
    const intent = intactIntent(row)
    if (intent?.kind !== "email.send") continue
    for (const address of intent.args.to) {
      const plain = plainAddress(address)
      if (plain !== undefined) known.add(plain.toLowerCase())
    }
  }
  return known
}

type Confirmed = ReadonlyMap<string, "business" | "personal">

/** The domains a stored email showed the owner; none for one that was altered. */
function domainsIn(row: Record<string, unknown>): readonly RecipientDomain[] {
  const intent = intactIntent(row)
  return intent?.kind === "email.send" ? (intent.recipientDomains ?? []) : []
}

/** What the owner made of a domain. A personal domain's subdomains are personal with it. */
export function madeOf(
  confirmed: Confirmed,
  domain: string
): "business" | "personal" | undefined {
  return (
    confirmed.get(domain) ??
    (withParents(domain).some((parent) => confirmed.get(parent) === "personal")
      ? "personal"
      : undefined)
  )
}

/**
 * What the owner made of each domain: the one the emails they approved with their passkey showed
 * them, corrected or not. There is no other list, so nothing but a signature adds to it.
 *
 * A domain they marked personal stays so until they change it back on a later card. An older card
 * that says business, changed or not, does not: they may not have looked at that line again. The
 * audit log gives the order, so a clock set back changes nothing.
 *
 * On a card for an email written with stand-ins only a domain made personal counts. One made a
 * business would let later emails there go, for the reason `approvedRecipients` gives.
 *
 * An approved email that was altered may have been the one that said personal. So it ends every
 * answer that said business before it, and an older card cannot bring one back.
 */
export function confirmedDomains(db: DatabaseSync): Confirmed {
  const rows = db
    .prepare(
      `SELECT i.payload_json, i.payload_hash, a.bundle_hash, i.edited_from, i.wording,
         (SELECT MIN(e.audit_seq) FROM intent_events e WHERE e.intent_id = i.id) AS made_at,
         (SELECT MIN(e.audit_seq) FROM intent_events e WHERE e.intent_id = i.id AND e.to_state = 'approved') AS approved_at
       FROM intents i JOIN approvals a ON a.intent_id = i.id
       WHERE i.kind = 'email.send' AND i.tier = 'approval' AND a.decision = 'approved'
         AND approved_at IS NOT NULL
       ORDER BY approved_at`
    )
    .all()
  const original = db.prepare(
    "SELECT payload_json, payload_hash, edited_from FROM intents WHERE id = ?"
  )
  /** Whether a card this one was edited from said personal, so the owner changed it themselves. */
  const saidPersonal = (from: unknown, domain: string): boolean => {
    for (let id = from; typeof id === "string";) {
      const row = original.get(id)
      const entries = row === undefined ? [] : domainsIn(row)
      if (entries.some((e) => e.domain === domain && e.kind === "personal"))
        return true
      id = row?.["edited_from"]
    }
    return false
  }
  const confirmed = new Map<string, "business" | "personal">()
  const personalAt = new Map<string, number>()
  let alteredAt = 0
  for (const row of rows) {
    if (!isIntact(row["payload_json"], row["bundle_hash"])) {
      alteredAt = Number(row["approved_at"])
      for (const [domain, kind] of confirmed)
        if (kind === "business") confirmed.delete(domain)
      continue
    }
    for (const { domain, kind } of domainsIn(row)) {
      if (kind === "provider" || isPersonalDomain(domain)) continue
      if (kind === "business" && row["wording"] !== null) continue
      if (kind === "personal") {
        for (const known of confirmed.keys())
          if (known.endsWith(`.${domain}`)) confirmed.delete(known)
        personalAt.set(domain, Number(row["approved_at"]))
      } else if (Number(row["made_at"]) < alteredAt) {
        continue
      } else if (madeOf(confirmed, domain) === "personal") {
        const since = Math.max(
          ...withParents(domain).map((name) => personalAt.get(name) ?? 0)
        )
        if (
          Number(row["made_at"]) < since ||
          !saidPersonal(row["edited_from"], domain)
        )
          continue
      }
      confirmed.set(domain, kind)
    }
  }
  return confirmed
}

/** Every domain an email goes to, each once, with how eido counts it now. */
export function recipientDomains(
  db: DatabaseSync,
  args: EmailSend["args"]
): RecipientDomain[] {
  const confirmed = confirmedDomains(db)
  return [...new Set(recipientsOf(args).map(domainOf))].map((domain) => ({
    domain,
    kind: isPersonalDomain(domain)
      ? "provider"
      : (madeOf(confirmed, domain) ?? "business"),
  }))
}

/**
 * What is wrong with the domains of an email the owner edited, if anything: each has to be one
 * the card showed and the email still goes to, and a mail provider cannot be made a business.
 */
export function domainsProblem(
  edited: EmailSend,
  original: Intent | undefined
): string | undefined {
  const entries = edited.recipientDomains ?? []
  const shown = new Map(
    original?.kind === "email.send"
      ? original.recipientDomains?.map((entry) => [entry.domain, entry.kind])
      : []
  )
  const used = new Set(recipientsOf(edited.args).map(domainOf))
  if (new Set(entries.map((entry) => entry.domain)).size !== entries.length)
    return "a domain is listed twice"
  for (const { domain, kind } of entries) {
    if (!used.has(domain) || !shown.has(domain))
      return `${domain} was not among the domains shown`
    if (kind === shown.get(domain)) continue
    if (kind === "provider") return `${domain} is not a mail provider`
    if (kind === "business" && isPersonalDomain(domain))
      return `${domain} cannot count as a business: anyone can have an address there`
  }
  return undefined
}

/**
 * What the emails decided before say of this one, so that the owner's rules do not decide it again:
 * they turned down or changed one to the same people with the same subject, or the same email was
 * sent, or may have been, as one may that was approved before the database was put back from a
 * backup. Letter case, order and spacing make no difference.
 *
 * One that was altered and stopped is turned down once they discard it, and one that failed after
 * its call went out counts as sent until they say that it did not happen. As the stored text may
 * be altered, what was approved is compared too: by the kept copy, and by its hash, which outlasts
 * the copy. The stored text still counts, since any match here only asks the owner.
 *
 * With neither text left as it was, nobody can tell who such an email went to or what it was about.
 * It may have been like this one, so for a while it counts against every email.
 *
 * One written with stand-ins counts, altered or not, only for another that was (`byStandIn`). That
 * one waits all the same, so what is found is for the owner's card alone. An email with an address
 * in it that waits because of one with a stand-in would say whom that stands for.
 *
 * `edited` is the card the owner is changing: it and those it was edited from say nothing.
 */
export function decidedBefore(
  db: DatabaseSync,
  intent: EmailSend,
  { edited = "", byStandIn = false }: { edited?: string; byStandIn?: boolean }
): EmailHold[] {
  const plain = (text: string) =>
    text.normalize("NFKC").toLowerCase().replaceAll(/\s+/g, " ").trim()
  const about = (email: EmailSend["args"]) =>
    JSON.stringify([recipientsOf(email).sort(), plain(email.subject)])
  const hash = payloadHash(intent)
  const wanted = about(intent.args)
  const body = plain(intent.args.body)
  const said = (reason: string) =>
    `EXISTS (SELECT 1 FROM intent_events e WHERE e.intent_id = i.id AND e.reason = '${reason}')`
  const rows = db
    .prepare(
      `WITH RECURSIVE own(id) AS (
         SELECT ? UNION SELECT i.edited_from FROM intents i JOIN own ON own.id = i.id WHERE i.edited_from IS NOT NULL)
       SELECT i.payload_json, s.payload_json AS approved_json,
         COALESCE(a.bundle_hash, i.payload_hash) AS decided_hash,
         (SELECT MAX(l.ts) FROM intent_events e JOIN audit_log l ON l.seq = e.audit_seq WHERE e.intent_id = i.id) AS decided_at,
         i.state = 'rejected' OR ${said(ALTERED_DISCARDED)} AS turned_down
       FROM intents i LEFT JOIN approved_payloads s ON s.intent_id = i.id
         LEFT JOIN approvals a ON a.intent_id = i.id
       WHERE i.kind = 'email.send' AND i.id NOT IN (SELECT id FROM own)
         ${byStandIn ? "" : "AND i.wording IS NULL"}
         AND (i.state IN ('approved', 'executed', 'rejected')
         OR (i.state = 'failed' AND (${said(ALTERED_DISCARDED)} OR ${said(RESTORED_REASON)}
           OR (NOT ${said(RESOLVED_NOT_HAPPENED)}
             AND EXISTS (SELECT 1 FROM execution_attempts x
                         WHERE x.intent_id = i.id AND x.direction = 'execute')))))`
    )
    .all(edited)
  const since = new Date(Date.now() - ALTERED_RECORD_ASKS_MS).toISOString()
  const found = new Set<EmailHold>()
  for (const row of rows) {
    const texts = [row["payload_json"], row["approved_json"]]
    if (
      String(row["decided_at"]) > since &&
      !texts.some((text) => isIntact(text, row["decided_hash"]))
    )
      found.add("altered_record")
    const same = row["decided_hash"] === hash
    const alike = texts
      .map(intentIn)
      .flatMap((one) => (one?.kind === "email.send" ? [one.args] : []))
      .filter((email) => about(email) === wanted)
    if (!same && alike.length === 0) continue
    if (row["turned_down"] === 1) found.add("turned_down")
    else if (same || alike.some((email) => plain(email.body) === body))
      found.add("sent_before")
  }
  return DECIDED.filter((hold) => found.has(hold))
}

/** What `decidedBefore` finds, the one that says most about the email first. */
const DECIDED: readonly EmailHold[] = [
  "turned_down",
  "sent_before",
  "altered_record",
]

/**
 * A run this long is encoded data and no word: whatever it holds, nobody can read it on the card.
 */
const ENCODED = /[A-Za-z0-9+/_=-]{60}|[!-~]{200}/

type Words = { subject: string; body: string }

/**
 * The two parts of an email, each beside the other, since one can say what the other gives. A
 * subject of one plain word is no password because the text speaks of a sign-in somewhere.
 */
const partsOf = ({ subject, body }: Words) => [
  { text: subject, under: /\d/.test(subject) ? body : "" },
  { text: body, under: subject },
]

/**
 * Whether an email gives a password, a sign-in code or a key away, by the finder everything that
 * leaves the Mac goes through (ADR 0023).
 */
export function givesSecret(words: Words): boolean {
  const item = partsOf(words)
  return item.some(({ text, under }) =>
    findPrivate(text, { hide: [], terms: {}, under, item }).stretches.some(
      ({ kind }) => kind === "secret"
    )
  )
}

/** Whether an email gives a secret away, or holds what nobody can read. */
const givesSecretOrUnread = (words: Words): boolean =>
  // Encoded data first, since every pattern after it would take long on such a text.
  [words.subject, words.body].some(
    (text) => ENCODED.test(text) || ENCODED.test(foldText(text))
  ) || givesSecret(words)

/**
 * Whether an email speaks of a password or a code at all, or holds a card, account or other long
 * number. The finder can miss a secret that is said in a way it does not know.
 */
const nearSecret = (words: Words): boolean =>
  partsOf(words).some(
    ({ text }) =>
      mentionsSecret(text) ||
      findPrivate(text, { hide: ["numbers"], terms: {} }).stretches.length > 0
  )

/** Whether an email holds something of a secret that always waits, whatever the rules say. */
export const holdsSecret = (words: Words): boolean =>
  givesSecretOrUnread(words) || nearSecret(words)

/**
 * A link, or a bare domain that mail apps turn into one: whoever gets it trusts it, because it
 * comes from the owner.
 */
const LINK =
  /:\/\/|\b(?:https?|ftp|mailto|tel|sms|data|javascript):|\b[a-z0-9][a-z0-9-]{0,62}\.[a-z]{2,24}\b/i

/** Words that make an email look to be about money, contracts, taxes or legal matters. */
const WEIGHTY: readonly RegExp[] = [
  // An account, order or reference number.
  /\d{6}/,
  /[$€£¥₹]\s?\d|\b\d[\d.,]{0,15}\s?(?:k|usd|eur|gbp|cad|aud|dollars?|euros?|pounds?)\b/i,
  /\b(?:pay(?:ing|ment|ments|able|ee|out|roll|s)?|paid|unpaid|invoic\w*|refund\w*|reimburs\w*|deposit\w*|escrow|down ?payment|wir(?:e|ed|ing)|transfer(?:red|s)?|bank\w*|routing|iban|swift|ach|venmo|zelle|paypal|cash|cheques?|price\w*|pricing|quot(?:e|es|ed|ation)|cost\w*|fees?|bill(?:s|ed|ing)?|budget\w*|money|funds?|financ\w*|loan\w*|lend\w*|debt\w*|mortgage\w*|interest rate|credit\w*|salary|wages?|bonus\w*|equity|invest\w*|shares?|purchas\w*|buy(?:ing|er|ers)?|sell(?:ing|er|ers)?|sale|offers?|bid\w*|discount\w*|subscri\w*)\b/i,
  /\b(?:contract\w*|agreements?|agree(?:d|s)?|accept(?:ed|ance|s|ing)?|terms|sign(?:ed|ing|ature|atures|s)?|counter-?sign\w*|commit(?:ment|ments|ted|s)?|approv\w*|authori[sz]\w*|consent\w*|guarant\w*|warrant\w*|lease\w*|rent\w*|tenan\w*|landlord\w*|evict\w*|terminat\w*|cancel\w*|resign\w*|deeds?|closing date|nda|confidential\w*|liab\w*|indemn\w*|waiv\w*|insur\w*|claims?|dispute\w*)\b/i,
  /\b(?:tax(?:es|able|ed)?|irs|w-?[29]|1099|1040|k-?1|deduct\w*|audit\w*|accountant\w*|cpa|bookkeep\w*|filing|filed|llc|incorporat\w*)\b/i,
  /\b(?:legal\w*|law(?:yer|yers|suit|suits|s)?|attorney\w*|counsel|court\w*|judge\w*|sue[ds]?|suing|litigat\w*|settle(?:ment|d|s)?|subpoena\w*|arbitrat\w*|complaint\w*|police|visa|immigra\w*|passport\w*|licen[cs]\w*)\b/i,
]

/** Whether the text looks to be about money, contracts, taxes, legal matters or health. */
export function looksWeighty(text: string, config: SensitivityConfig): boolean {
  return (
    WEIGHTY.some((pattern) => pattern.test(text)) ||
    isDeterministicSensitive(text, config)
  )
}

type Judged = { rule: EmailRule } | { hold: EmailHold }

/** Who asks to send, and the owner's rules in force now. */
export type EmailAccess = StepRules & { party: string }

/** The people and companies whose lines count for email. One that names no area counts everywhere. */
const people = (layers: EmailAccess["layers"]) =>
  layers.flatMap((layer) =>
    layer.groups.filter(
      ({ kind, areas }) =>
        (kind === "person" || kind === "company") &&
        (areas.length === 0 || areas.includes("email"))
    )
  )

/** Whether a line speaks of this group and nothing more, for email. */
function speaksOf(thing: string, group: string): boolean {
  const parsed = parseThing(thing)
  return (
    parsed?.kind === "group" &&
    parsed.ids.length === 1 &&
    parsed.ids[0] === group &&
    (parsed.area === undefined || parsed.area === "email")
  )
}

/**
 * Whether a line that lets this party go ahead names exactly this address or domain. A line for a
 * company covers its subdomains too, but the owner did not write those, so one is not let through
 * on its own.
 */
function names({ layers, party }: EmailAccess, wanted: string) {
  return people(layers).some(
    (group) =>
      group.match.some(
        (entry) => entry.toLowerCase().replace(/^@/, "") === wanted
      ) &&
      layers.some((layer) =>
        layer.lines.some(
          (line) =>
            line.party === party &&
            speaksOf(line.thing, group.id) &&
            line.act === 2
        )
      )
  )
}

/** What the gate itself knows of who the owner writes to, read once for a whole email. */
type Known = {
  access: EmailAccess
  /** The addresses the owner wrote to. */
  written: ReadonlySet<string>
  confirmed: Confirmed
}

const knownNow = (db: DatabaseSync, access: EmailAccess): Known => ({
  access,
  written: approvedRecipients(db),
  confirmed: confirmedDomains(db),
})

/**
 * The domain an address is easy to take for, among those the owner knows, whatever their rules let
 * go. Not where they wrote down that very address or domain themselves, or answered for
 * the domain and wrote to the address.
 */
function lookalikeOf(
  address: string,
  { access, written, confirmed }: Known
): string | undefined {
  const domain = domainOf(address)
  if (plainAddress(address) === undefined || isPersonalDomain(domain))
    return undefined
  if (written.has(address) && madeOf(confirmed, domain) !== undefined)
    return undefined
  const listed = people(access.layers).flatMap((group) =>
    group.match.map((entry) => entry.toLowerCase().replace(/^@/, ""))
  )
  if (listed.includes(address) || listed.includes(domain)) return undefined
  return lookedLike(domain, [
    ...PERSONAL_DOMAINS,
    ...[...written, ...listed].map(domainOf),
    ...confirmed.keys(),
  ])
}

/**
 * Each domain among `addresses` that is easy to take for one the owner knows, with that one. It is
 * for changes that carry no answer about a domain, so an address they wrote to is one they know.
 */
export function lookalikes(
  db: DatabaseSync,
  rules: StepRules,
  addresses: readonly string[]
): { domain: string; like: string }[] {
  const known = knownNow(db, { ...rules, party: EIDO })
  const found = new Map<string, string>()
  for (const each of addresses) {
    const address = each.toLowerCase()
    const like = known.written.has(address)
      ? undefined
      : lookalikeOf(address, known)
    if (like !== undefined) found.set(domainOf(address), like)
  }
  return [...found].map(([domain, like]) => ({ domain, like }))
}

/** Whether what decided is a line about a topic, alone or together with who it is from. */
function isTopicLine({ layers }: EmailAccess, thing: string): boolean {
  const parsed = parseThing(thing)
  return (
    parsed?.kind === "group" &&
    layers.some((layer) =>
      layer.groups.some(
        ({ id, kind }) => kind === "topic" && parsed.ids.includes(id)
      )
    )
  )
}

function judge(address: string, known: Known): Judged {
  const { access, written, confirmed } = known
  // An address the gate cannot read is one it cannot place.
  if (plainAddress(address) === undefined) return { hold: "personal" }
  const domain = domainOf(address)
  const { act, actFrom } = decideRecipient(
    access,
    access.party,
    "email",
    address
  )
  // A line for a kind of sender says who it is about and names nobody, so it lets nothing past the
  // checks below.
  const listed = actFrom.startsWith("group:")
  if (act < 2) {
    if (isTopicLine(access, actFrom)) return { hold: "topic_ask" }
    return { hold: listed ? "listed_ask" : "asks" }
  }
  if (listed && names(access, address)) return { rule: "listed" }
  const made = madeOf(confirmed, domain)
  // Anyone can have an address at a personal domain, so a line for the whole of one is not enough.
  if (isPersonalDomain(domain) || made === "personal")
    return { hold: "personal" }
  if (listed && names(access, domain)) return { rule: "listed" }
  if (made === "business" && written.has(address))
    return { rule: "known_address" }
  if (lookalikeOf(address, known) !== undefined) return { hold: "lookalike" }
  // eido only guesses that a domain it does not know is a business, so the owner sees it first.
  return { hold: made === undefined ? "first_domain" : "first_email" }
}

/** Whether the subject or the text of an email holds something. */
function textHolds(
  { args }: EmailSend,
  check: (text: string) => boolean
): boolean {
  const raw = `${args.subject}\n${args.body}`
  // Wide letters and the like read the same to whoever gets it, so they are checked folded too.
  return [raw, foldText(raw)].some(check)
}

/**
 * What the rules say of one email, the daily limit aside: `propose` counts that in the transaction
 * that stores the email. Every recipient has to pass.
 */
export function judgeEmail(
  db: DatabaseSync,
  access: EmailAccess,
  intent: EmailSend,
  config: SensitivityConfig
): EmailVerdict {
  const recipients = recipientsOf(intent.args)
  if (recipients.length === 0 || intent.args.draftId !== undefined)
    return { go: false, hold: "personal" }
  const known = knownNow(db, access)
  // An email to several people is named by the widest reason, a known address.
  let rule: EmailRule = "listed"
  for (const address of recipients) {
    const judged = judge(address, known)
    if ("hold" in judged) return { go: false, hold: judged.hold }
    if (judged.rule === "known_address") rule = judged.rule
  }
  if (recipients.length > MAX_UNASKED_RECIPIENTS)
    return { go: false, hold: "many_recipients" }
  if (givesSecretOrUnread(intent.args)) return { go: false, hold: "secret" }
  if (textHolds(intent, (text) => LINK.test(text)))
    return { go: false, hold: "link" }
  if (textHolds(intent, (text) => looksWeighty(text, config)))
    return { go: false, hold: "sensitive_text" }
  // Last, so that the card names the plainer reason where there is one.
  if (nearSecret(intent.args)) return { go: false, hold: "secret" }
  return { go: true, rule }
}

/** The reasons that warn: something may be wrong with the email, or approving it opens more later. */
const WARNS: readonly EmailHold[] = [
  "steered",
  "lookalike",
  "secret",
  "turned_down",
  "sent_before",
  "first_email",
]

/**
 * All that warns about an email, whatever holds it and whichever reason came first. `decided` is
 * what `decidedBefore` said of it. `byStandIn` is set for one written with stand-ins: approving it
 * lets no later one go (`approvedRecipients`), so nothing warns of that.
 */
export function emailWarnings(
  db: DatabaseSync,
  access: EmailAccess,
  intent: EmailSend,
  decided: readonly EmailHold[],
  byStandIn: boolean
): EmailHold[] {
  const known = knownNow(db, access)
  const found = new Set<EmailHold>(decided)
  if (holdsSecret(intent.args)) found.add("secret")
  for (const address of recipientsOf(intent.args)) {
    if (lookalikeOf(address, known) !== undefined) found.add("lookalike")
    const judged = judge(address, known)
    if ("hold" in judged) found.add(judged.hold)
  }
  if (byStandIn) found.delete("first_email")
  return WARNS.filter((hold) => found.has(hold))
}

/** Said on the card whenever a domain is new, since approving answers for it whatever the rules. */
const NEW_DOMAIN_NOTE =
  "Check that Business or Personal is right for each domain, and choose Edit if it isn't. eido keeps your answer when you approve."

/** Whether an email goes to a domain the owner has not yet said is a business or personal. */
function hasNewDomain(db: DatabaseSync, email: EmailSend): boolean {
  const confirmed = confirmedDomains(db)
  return (email.recipientDomains ?? []).some(
    ({ domain, kind }) =>
      kind !== "provider" && madeOf(confirmed, domain) === undefined
  )
}

/** What the card tells the owner about an email that waits. */
export const HOLD_WORDS: Readonly<Record<EmailHold, string>> = {
  asks: "Your rules ask you about every email.",
  listed_ask: "Your rules always ask for someone it goes to.",
  topic_ask:
    "Your rules ask about some topics, and eido can't tell if this email is about one.",
  personal:
    "It goes to a personal address, or to one eido can't tell is a business.",
  lookalike:
    "Someone it goes to has a domain that looks like another one you know.",
  first_domain: "You haven't confirmed how eido counts a domain it goes to.",
  first_email:
    "You haven't approved a new email to someone it goes to before. Once this one is sent, later emails to the business addresses in To may go without asking.",
  secret: "The text may hold a password, a code or an account number.",
  link: "It has a link in it.",
  sensitive_text:
    "It may be about money, contracts, taxes, legal matters or health.",
  many_recipients: `It goes to more than ${String(MAX_UNASKED_RECIPIENTS)} people.`,
  sent_before: "This same email was already sent once, or may have been.",
  turned_down:
    "You turned down, changed or did not answer an email to the same people with this subject before.",
  altered_record:
    "The record of an earlier email was altered, so eido asks about every email for a while.",
  daily_limit:
    "The most emails you let go without asking in a day have gone already.",
  hears_replies:
    "It asks to hear the replies too, and your rules don’t give that much yet.",
  steered:
    "Claude read a reply in the last day that looks written to steer it.",
}

/** What the card tells the owner about a draft of eido's own that waits for what is in it. */
export const DRAFT_HOLD_WORDS =
  "It may hold a password or a code, so eido asks before it saves the draft in your mail."

/** What the gate writes on the card of a draft that waits, after the words it came with. */
export function draftNote(
  said: string | undefined,
  draft: Words
): string | null {
  const parts = [said, givesSecret(draft) ? DRAFT_HOLD_WORDS : undefined]
  return parts.filter((part) => part !== undefined).join(" ") || null
}

/** The same for another party's text, which waits whatever it holds: the owner is told to look. */
export function textNote(
  said: string | undefined,
  body: string
): string | null {
  const parts = [
    said,
    holdsSecret({ subject: "", body }) ? HOLD_WORDS.secret : undefined,
  ]
  return parts.filter((part) => part !== undefined).join(" ") || null
}

/**
 * What the gate writes on the card of an email that waits, after the words it came with: what holds
 * it, then all that warns. `byStandIn` is set for one written with stand-ins, where the owner's
 * answer on a new domain is not kept (`confirmedDomains`).
 */
export function emailNote(
  db: DatabaseSync,
  said: string | undefined,
  email: EmailSend,
  hold: EmailHold | undefined,
  warnings: readonly EmailHold[],
  byStandIn: boolean
): string | null {
  const parts = [
    said,
    !byStandIn && hasNewDomain(db, email) ? NEW_DOMAIN_NOTE : undefined,
    hold === undefined || warnings.includes(hold)
      ? undefined
      : HOLD_WORDS[hold],
    ...warnings.map((warning) => HOLD_WORDS[warning]),
  ]
  return parts.filter((part) => part !== undefined).join(" ") || null
}

/** Takes the sentences of `among` off the end of a note, and says which there were, in order. */
function takenOff(note: string, among: readonly string[]) {
  let said = note
  const taken: string[] = []
  for (;;) {
    // A stored note may be older, with a sentence in other letter case.
    const end = among
      .map((words) => ({ words, end: said.slice(-words.length) }))
      .find((one) => one.end.toLowerCase() === one.words.toLowerCase())?.end
    if (end === undefined) return { said, taken }
    taken.unshift(end)
    said = said.slice(0, -end.length).trimEnd()
  }
}

/** The words an email, a text or a draft came with: a stored note without what the gate added to them. */
export const saidBefore = (note: string | null): string | undefined =>
  takenOff(note ?? "", [
    ...Object.values(HOLD_WORDS),
    NEW_DOMAIN_NOTE,
    DRAFT_HOLD_WORDS,
  ]).said || undefined

/** The sentences at the end of a note that warn the owner, which the card marks. */
export const warningsIn = (note: string): string[] =>
  takenOff(
    note,
    WARNS.map((hold) => HOLD_WORDS[hold])
  ).taken
