import type { DatabaseSync } from "node:sqlite"
import { foldText, groupThing, validateIntent } from "@eido/schemas"
import type {
  GateAccessRules,
  GateAssistantEmailRules,
  Intent,
} from "@eido/schemas"
import { decideRecipient } from "../decisions/places"
import { isDeterministicSensitive } from "../sensitivity"
import type { SensitivityConfig } from "../sensitivity"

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
  | "daily_limit"

export type EmailVerdict =
  { go: true; rule: EmailRule } | { go: false; hold: EmailHold }

/** The most emails that go without asking in any rolling day. */
export const EMAILS_UNASKED_PER_DAY = 10

/** What the old access page suggested, for its table. */
export const SUGGESTED_EMAIL_RULES: GateAssistantEmailRules = {
  business: "known_address",
  holdSensitive: true,
  perDay: 10,
  allow: [],
  ask: [],
}

/** An email to more people than this waits, whoever they are. */
export const MAX_UNASKED_RECIPIENTS = 5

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

/**
 * Mail providers anyone can open a mailbox at, and services that hide the real address. A
 * subdomain of one counts as the provider. No such list is complete: a provider that is missing
 * reads as a business, which is why the suggested rules let nobody new be written to unasked.
 */
const PERSONAL_DOMAINS: ReadonlySet<string> = new Set(
  `gmail.com googlemail.com icloud.com me.com mac.com aol.com aim.com proton.me protonmail.com
  protonmail.ch pm.me passmail.net passmail.com simplelogin.com duck.com mozmail.com hey.com
  fastmail.com fastmail.fm mail.com email.com usa.com zoho.com zohomail.com yandex.com yandex.ru
  ya.ru mail.ru bk.ru inbox.ru list.ru rambler.ru tutanota.com tutanota.de tutamail.com tuta.io
  tuta.com keemail.me hushmail.com mailfence.com posteo.de posteo.net mailbox.org runbox.com
  disroot.org riseup.net web.de freenet.de t-online.de arcor.de orange.fr wanadoo.fr free.fr
  laposte.net sfr.fr neuf.fr libero.it virgilio.it tiscali.it alice.it tin.it telefonica.net
  terra.com terra.com.br uol.com.br bol.com.br ig.com.br qq.com foxmail.com 163.com 126.com
  sina.com sina.cn sohu.com yeah.net 139.com 189.cn naver.com daum.net hanmail.net nate.com
  rediffmail.com comcast.net xfinity.com verizon.net att.net sbcglobal.net bellsouth.net
  pacbell.net ameritech.net swbell.net cox.net charter.net spectrum.net roadrunner.com rr.com
  twc.com earthlink.net mindspring.com optonline.net optimum.net frontier.com frontiernet.net
  windstream.net centurylink.net centurytel.net embarqmail.com q.com juno.com netzero.net
  netzero.com hawaiiantel.net hawaii.rr.com suddenlink.net mediacombb.net tds.net btinternet.com
  btopenworld.com sky.com talktalk.net virginmedia.com ntlworld.com blueyonder.co.uk shaw.ca
  rogers.com sympatico.ca telus.net videotron.ca bigpond.com bigpond.net.au optusnet.com.au
  iinet.net.au xtra.co.nz bluewin.ch ziggo.nl planet.nl kpnmail.nl telenet.be skynet.be
  excite.com lycos.com inbox.com gmx.us rocketmail.com ymail.com msn.com passport.com
  fastmail.co.uk fastmail.net startmail.com pobox.com skiff.com cock.li ctemplar.com onet.pl wp.pl
  o2.pl interia.pl op.pl gazeta.pl seznam.cz email.cz centrum.cz atlas.cz azet.sk post.cz ukr.net
  i.ua meta.ua abv.bg mail.bg sapo.pt walla.co.il walla.com citromail.hu freemail.hu inbox.lv
  inbox.lt mail.ee hot.ee otenet.gr in.gr mynet.com vodafone.it tim.it inwind.it iol.it aruba.it
  numericable.fr bbox.fr aliceadsl.fr club-internet.fr gmx.net 1und1.de kabelmail.de vodafone.de
  online.de ewetel.net telia.com spray.se bredband.net online.no telenor.no hotmail.no jubii.dk
  stofanet.dk luukku.com kolumbus.fi suomi24.fi docomo.ne.jp softbank.ne.jp ezweb.ne.jp au.com
  i.softbank.jp nifty.com biglobe.ne.jp ocn.ne.jp so-net.ne.jp hinet.net seed.net.tw pchome.com.tw
  netvigator.com singnet.com.sg streamyx.com indiatimes.com sify.com in.com telkomsa.net
  mweb.co.za webmail.co.za vodamail.co.za consultant.com engineer.com europe.com post.com
  dr.com lawyer.com accountant.com techie.com writeme.com iname.com myself.com cheerful.com
  asia.com workmail.com contractor.net financier.com programmer.net berlin.com london.com
  privaterelay.appleid.com simplelogin.io aleeas.com slmail.me addy.io anonaddy.com anonaddy.me
  relay.firefox.com cloaked.id erine.email onmicrosoft.com mailinator.com guerrillamail.com sharklasers.com 10minutemail.com temp-mail.org yopmail.com
  trashmail.com getnada.com dispostable.com maildrop.cc`
    .split(/\s+/)
    .filter((domain) => domain !== "")
)
/** Providers with a domain per country: yahoo.co.uk, hotmail.fr, outlook.com.br. */
const PERSONAL_BRANDS: ReadonlySet<string> = new Set([
  "yahoo",
  "hotmail",
  "outlook",
  "live",
  "gmx",
  "yandex",
  "aol",
  "gmail",
  "icloud",
  "msn",
])

/** The domain and every parent of it with at least two labels, the domain first. */
function withParents(domain: string): string[] {
  const labels = domain.split(".")
  return labels.slice(0, -1).map((_, index) => labels.slice(index).join("."))
}

function countryBrand(domain: string): boolean {
  const labels = domain.split(".")
  const rest = labels.slice(-3)
  // brand.tld, brand-mail.tld, or brand.co.uk and brand.com.br.
  return (
    (rest.at(-2) ?? "").split("-").some((part) => PERSONAL_BRANDS.has(part)) ||
    (rest.length === 3 &&
      PERSONAL_BRANDS.has(rest[0] ?? "") &&
      (rest[1] ?? "").length <= 3)
  )
}

/**
 * Whether the gate counts a domain as personal: a mail provider it knows, or a name it cannot
 * read. One written in another alphabet (`xn--`) can look like a different one.
 */
export function isPersonalDomain(domain: string): boolean {
  return (
    withParents(domain).some((candidate) => PERSONAL_DOMAINS.has(candidate)) ||
    countryBrand(domain) ||
    domain.split(".").some((label) => label.startsWith("xn--"))
  )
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

/** Whether a domain is easy to take for one of `known` without being it. */
function looksLike(domain: string, known: Iterable<string>): boolean {
  for (const other of known)
    if (
      other !== domain &&
      other.length >= 6 &&
      (oneSlipApart(domain, other) || lookOf(domain) === lookOf(other))
    )
      return true
  return false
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
 */
export function approvedRecipients(db: DatabaseSync): ReadonlySet<string> {
  const rows = db
    .prepare(
      `SELECT payload_json FROM intents i
       WHERE i.kind = 'email.send' AND i.state = 'executed' AND i.tier = 'approval'
         AND EXISTS (SELECT 1 FROM approvals a WHERE a.intent_id = i.id AND a.decision = 'approved' AND a.bundle_hash = i.payload_hash)`
    )
    .all()
  const known = new Set<string>()
  for (const row of rows) {
    const checked = validateIntent(JSON.parse(String(row["payload_json"])))
    if (!checked.ok) continue
    if (checked.value.kind !== "email.send") continue
    for (const address of checked.value.args.to) {
      const plain = plainAddress(address)
      if (plain !== undefined) known.add(plain.toLowerCase())
    }
  }
  return known
}

type Confirmed = ReadonlyMap<string, "business" | "personal">

/** The domains in a stored payload, which was checked against its schema when it was stored. */
const domainsIn = (json: unknown): RecipientDomain[] =>
  typeof json === "string" ? (JSON.parse(json) as RecipientDomain[]) : []

/** What the owner made of a domain. A personal domain's subdomains are personal with it. */
function madeOf(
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
 */
export function confirmedDomains(db: DatabaseSync): Confirmed {
  const rows = db
    .prepare(
      `SELECT json_extract(i.payload_json, '$.recipientDomains') AS domains, i.edited_from,
         (SELECT MIN(e.audit_seq) FROM intent_events e WHERE e.intent_id = i.id) AS made_at,
         (SELECT MIN(e.audit_seq) FROM intent_events e WHERE e.intent_id = i.id AND e.to_state = 'approved') AS approved_at
       FROM intents i JOIN approvals a ON a.intent_id = i.id
       WHERE i.kind = 'email.send' AND i.tier = 'approval' AND a.decision = 'approved' AND a.bundle_hash = i.payload_hash
         AND domains IS NOT NULL AND approved_at IS NOT NULL
       ORDER BY approved_at`
    )
    .all()
  const original = db.prepare(
    "SELECT json_extract(payload_json, '$.recipientDomains') AS domains, edited_from FROM intents WHERE id = ?"
  )
  /** Whether a card this one was edited from said personal, so the owner changed it themselves. */
  const saidPersonal = (from: unknown, domain: string): boolean => {
    for (let id = from; typeof id === "string";) {
      const row = original.get(id)
      const entries = domainsIn(row?.["domains"])
      if (entries.some((e) => e.domain === domain && e.kind === "personal"))
        return true
      id = row?.["edited_from"]
    }
    return false
  }
  const confirmed = new Map<string, "business" | "personal">()
  const personalAt = new Map<string, number>()
  for (const row of rows)
    for (const { domain, kind } of domainsIn(row["domains"])) {
      if (kind === "provider" || isPersonalDomain(domain)) continue
      if (kind === "personal") {
        for (const known of confirmed.keys())
          if (known.endsWith(`.${domain}`)) confirmed.delete(known)
        personalAt.set(domain, Number(row["approved_at"]))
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
 * What the owner already decided about an email like this one: they turned down or changed one to
 * the same people with the same subject, or the same email was sent, or may have been. Whichever
 * it was, their rules do not decide it again. Letter case, order and spacing make no difference.
 */
export function decidedBefore(
  db: DatabaseSync,
  args: EmailSend["args"]
): "turned_down" | "sent_before" | undefined {
  const plain = (text: string) =>
    text.normalize("NFKC").toLowerCase().replaceAll(/\s+/g, " ").trim()
  const about = (email: EmailSend["args"]) =>
    JSON.stringify([recipientsOf(email).sort(), plain(email.subject)])
  const rows = db
    .prepare(
      "SELECT state, payload_json FROM intents WHERE kind = 'email.send' AND state IN ('approved', 'executed', 'rejected')"
    )
    .all()
  let sent = false
  for (const row of rows) {
    const checked = validateIntent(JSON.parse(String(row["payload_json"])))
    if (!checked.ok || checked.value.kind !== "email.send") continue
    const other = checked.value.args
    if (about(other) !== about(args)) continue
    if (row["state"] === "rejected") return "turned_down"
    sent ||= plain(other.body) === plain(args.body)
  }
  return sent ? "sent_before" : undefined
}

/** Text that always waits, whatever the rules say: a password, a key, a code or a long number. */
const SECRETS: readonly RegExp[] = [
  /\b(?:pass(?:word|code|phrase|wd)|pin code|one[- ]time code|verification code|security code|recovery (?:code|phrase|key)|seed phrase|private key|secret key|api[- _]?key|access token|bearer)\b/i,
  /-----BEGIN /,
  /\b(?:sk|pk|rk|ghp|gho|ghs|xox[abprs]|AKIA|eyJ)[-_A-Za-z0-9]{12,}/,
  // A card, account, IBAN or identity number, spaced or not.
  /(?:\d[ .-]?){12}/,
  /\bcodes?\b.{0,20}\d{4}/i,
  /\b[A-Z]{2}\d{2}[ ]?(?:[A-Z0-9]{4}[ ]?){3}/,
  /\b\d{3}-\d{2}-\d{4}\b/,
  // A long run of letters and digits reads as encoded data.
  /[A-Za-z0-9+/_=-]{60}/,
  // So does any unbroken run this long, on which the patterns below would also take seconds.
  /[!-~]{200}/,
]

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

/** Whether the text holds something that always waits: it reads as a secret or an identity number. */
export function holdsSecret(text: string): boolean {
  return SECRETS.some((pattern) => pattern.test(text))
}

/** Whether the text looks to be about money, contracts, taxes, legal matters or health. */
export function looksWeighty(text: string, config: SensitivityConfig): boolean {
  return (
    WEIGHTY.some((pattern) => pattern.test(text)) ||
    isDeterministicSensitive(text, config)
  )
}

type Judged = { rule: EmailRule } | { hold: EmailHold }

/** Who asks to send, and the owner's rules in force now. */
export type EmailAccess = {
  layers: readonly GateAccessRules[]
  party: string
}

/** The people and companies whose lines count for email. One that names no area counts everywhere. */
const people = (layers: EmailAccess["layers"]) =>
  layers.flatMap((layer) =>
    layer.groups.filter(
      ({ kind, areas }) =>
        kind !== "topic" && (areas.length === 0 || areas.includes("email"))
    )
  )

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
            line.thing === groupThing(group.id) &&
            line.act === 2
        )
      )
  )
}

function judge(
  address: string,
  access: EmailAccess,
  known: ReadonlySet<string>,
  confirmed: Confirmed
): Judged {
  // An address the gate cannot read is one it cannot place.
  if (plainAddress(address) === undefined) return { hold: "personal" }
  const domain = domainOf(address)
  const { act, actFrom } = decideRecipient(
    access.layers,
    access.party,
    "email",
    address
  )
  const listed = actFrom.startsWith("group:")
  if (act < 2) return { hold: listed ? "listed_ask" : "asks" }
  if (listed && names(access, address)) return { rule: "listed" }
  const made = madeOf(confirmed, domain)
  // Anyone can have an address at a personal domain, so a line for the whole of one is not enough.
  if (isPersonalDomain(domain) || made === "personal")
    return { hold: "personal" }
  if (listed && names(access, domain)) return { rule: "listed" }
  if (made === "business" && known.has(address))
    return { rule: "known_address" }
  const knownDomains = [
    ...[...known].map(domainOf),
    ...confirmed.keys(),
    ...people(access.layers).flatMap((group) => group.match.map(domainOf)),
  ]
  if (looksLike(domain, [...PERSONAL_DOMAINS, ...knownDomains]))
    return { hold: "lookalike" }
  // eido only guesses that a domain it does not know is a business, so the owner sees it first.
  return { hold: made === undefined ? "first_domain" : "first_email" }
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
  const raw = `${intent.args.subject}\n${intent.args.body}`
  // Wide letters and the like read the same to whoever gets it, so they are checked folded too.
  const holds = (check: (text: string) => boolean) =>
    [raw, foldText(raw)].some(check)
  const known = approvedRecipients(db)
  const confirmed = confirmedDomains(db)
  // An email to several people is named by the widest reason, a known address.
  let rule: EmailRule = "listed"
  for (const address of recipients) {
    const judged = judge(address, access, known, confirmed)
    if ("hold" in judged) return { go: false, hold: judged.hold }
    if (judged.rule === "known_address") rule = judged.rule
  }
  if (recipients.length > MAX_UNASKED_RECIPIENTS)
    return { go: false, hold: "many_recipients" }
  if (holds(holdsSecret)) return { go: false, hold: "secret" }
  if (holds((text) => LINK.test(text))) return { go: false, hold: "link" }
  if (holds((text) => looksWeighty(text, config)))
    return { go: false, hold: "sensitive_text" }
  return { go: true, rule }
}

/**
 * Checks and normalizes the rules before they are signed: every entry is a plain address or
 * domain, once, in lower case. A personal provider's whole domain cannot be let through, because
 * anyone can open a mailbox there; one address at it can. Throws with a message for the owner.
 */
export function checkedEmailRules(
  rules: GateAssistantEmailRules
): GateAssistantEmailRules {
  const entries = (list: readonly string[], name: string) => {
    const seen = new Set<string>()
    for (const entry of list) {
      const plain = entry.includes("@")
        ? plainAddress(entry)?.toLowerCase()
        : plainDomain(entry)
      if (plain === undefined)
        throw new Error(`${name} holds an entry that is no address or domain`)
      if (plain !== entry)
        throw new Error(`${name} entries must be in lower case`)
      if (seen.has(plain)) throw new Error(`${name} lists an entry twice`)
      if (name === "allow" && !plain.includes("@") && isPersonalDomain(plain))
        throw new Error(
          `allow cannot hold ${plain}: anyone can have an address there, so list the address`
        )
      seen.add(plain)
    }
  }
  entries(rules.allow, "allow")
  entries(rules.ask, "ask")
  return rules
}

/** Said on the card whenever a domain is new, since approving answers for it whatever the rules. */
export const NEW_DOMAIN_NOTE =
  "Check that Business or Personal is right for each domain, and choose Edit if it isn't. Eido keeps your answer when you approve."

/** Whether an email goes to a domain the owner has not yet said is a business or personal. */
export function hasNewDomain(db: DatabaseSync, email: EmailSend): boolean {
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
  personal:
    "It goes to a personal address, or to one Eido can't tell is a business.",
  lookalike:
    "Someone it goes to has a domain that looks like another one you know.",
  first_domain: "You haven't confirmed how Eido counts a domain it goes to.",
  first_email:
    "You haven't approved a new email to someone it goes to before. Once this one is sent, later emails to the business addresses in To may go without asking.",
  secret: "The text may hold a password, a code or an account number.",
  link: "It has a link in it.",
  sensitive_text:
    "It may be about money, contracts, taxes, legal matters or health.",
  many_recipients: `It goes to more than ${String(MAX_UNASKED_RECIPIENTS)} people.`,
  sent_before: "This same email was already sent once.",
  turned_down:
    "You turned down or changed an email to the same people with this subject before.",
  daily_limit:
    "The most emails you let go without asking in a day have gone already.",
}

/** The note without its reason to wait, which need not hold any more once the owner edited it. */
export function withoutHold(rationale: string | null): string | null {
  const words = Object.values(HOLD_WORDS).find((hold) =>
    rationale?.endsWith(` ${hold}`)
  )
  return words === undefined || rationale === null
    ? rationale
    : rationale.slice(0, -words.length - 1)
}
