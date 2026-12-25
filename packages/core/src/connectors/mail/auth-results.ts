import { domainToASCII } from "node:url"
import type { Mailbox, ParsedMessage } from "./parse"

// Sender authentication from the Authentication-Results header (RFC 8601). Mail passes through
// many hosts and each can add its own header, so a sender can plant one that says everything
// passed. The receiving host adds its own above all of those, so only a header at the very top
// counts, and only when its authserv-id names the host that received the mail.
//
// Two questions are asked of it. `trustedAuthResults` finds what failed, for the warnings.
// `senderVouched` decides whether the From address may be believed, for the owner's access rules:
// it wants proof, so a missing or unclear result is a no.

export type AuthMethod = "spf" | "dkim" | "dmarc"
export type AuthResults = Partial<Record<AuthMethod, string>>

/**
 * Authserv-ids of Proton's receiving hosts, matched as a domain or any subdomain of it. Not yet
 * confirmed against a real Bridge (#197): a wrong id here means no verdict is trusted, so no
 * authentication signal is raised and nobody is vouched for. It never trusts a verdict it should not.
 */
export const TRUSTED_AUTHSERV_IDS: readonly string[] = [
  "protonmail.ch",
  "proton.me",
]

/** The one name Gmail's receiving servers write, in both Authentication-Results and Received. */
export const GMAIL_AUTHSERV_IDS: readonly string[] = ["mx.google.com"]

/** Drops RFC 5322 comments, which may nest and may sit anywhere in the value. */
function stripComments(value: string): string {
  let depth = 0
  let quoted = false
  let out = ""
  for (const char of value) {
    if (char === '"' && depth === 0) quoted = !quoted
    if (!quoted && char === "(") depth++
    else if (!quoted && char === ")" && depth > 0) depth--
    else if (depth === 0) out += char
  }
  return out
}

function splitStatements(value: string): string[] {
  const parts: string[] = []
  let quoted = false
  let current = ""
  for (const char of value) {
    if (char === '"') quoted = !quoted
    if (char === ";" && !quoted) {
      parts.push(current)
      current = ""
    } else current += char
  }
  parts.push(current)
  return parts.map((p) => p.trim())
}

const RESULT = /^([a-z0-9-]+)\s*=\s*([a-z0-9-]+)/i
const PROPERTY = /\s([a-z]+\.[a-z0-9-]+)\s*=\s*(\S+)/gi

interface Statement {
  method: AuthMethod
  result: string
  /** What the result is about, such as `header.d`, by its name in lower case. */
  about: ReadonlyMap<string, string>
}

function isMethod(value: string): value is AuthMethod {
  return value === "spf" || value === "dkim" || value === "dmarc"
}

function readHeader(value: string): {
  authservId: string
  statements: Statement[]
} {
  const [head = "", ...parts] = splitStatements(stripComments(value))
  return {
    authservId: (head.split(/\s+/)[0] ?? "").toLowerCase(),
    statements: parts.flatMap((part) => {
      const match = RESULT.exec(part)
      const method = match?.[1]?.toLowerCase()
      const result = match?.[2]?.toLowerCase()
      if (method === undefined || result === undefined || !isMethod(method))
        return []
      const about = new Map(
        [...part.matchAll(PROPERTY)].map(([, name = "", of = ""]) => [
          name.toLowerCase(),
          of.replaceAll('"', ""),
        ])
      )
      return [{ method, result, about }]
    }),
  }
}

export function parseAuthenticationResults(value: string): {
  authservId: string
  results: AuthResults
} {
  const { authservId, statements } = readHeader(value)
  const results: AuthResults = {}
  for (const { method, result } of statements) {
    // A message can carry several DKIM signatures; one that verifies is enough.
    if (method === "dkim" && results.dkim === "pass") continue
    results[method] = result
  }
  return { authservId, results }
}

const isTrusted = (host: string, trusted: readonly string[]): boolean =>
  trusted.some((one) => host === one || host.endsWith(`.${one}`))

/**
 * The verdicts of the trusted Authentication-Results headers, or undefined when the topmost header
 * is missing or comes from a host that is not trusted. `headers` are in message order, top first.
 * Proton writes one header for each method, so those under the topmost that carry the same id are
 * read too, each for what none above it says: a planted one can add nothing but a warning.
 */
export function trustedAuthResults(
  headers: readonly string[],
  trustedAuthservIds: readonly string[] = TRUSTED_AUTHSERV_IDS
): AuthResults | undefined {
  const all = headers.map((header) => parseAuthenticationResults(header))
  const id = all[0]?.authservId
  if (id === undefined || !isTrusted(id, trustedAuthservIds)) return undefined
  const other = all.findIndex(({ authservId }) => authservId !== id)
  return all
    .slice(0, other === -1 ? undefined : other)
    .reduceRight<AuthResults>(
      (below, { results }) => ({ ...below, ...results }),
      {}
    )
}

const domainOf = (address: string): string => {
  const domain = address.slice(address.lastIndexOf("@") + 1).replace(/\.$/u, "")
  return domainToASCII(domain)
}

/**
 * Whether passing for one domain says something about a sender at the other: the same domain, or
 * one above it, whose owner decides what is under it. DMARC also counts one below, but telling
 * `mail.example.com` from someone's own `me.dyndns.example` takes a list of who gives out names.
 */
const speaksFor = (passed: string, from: string): boolean =>
  passed !== "" &&
  (passed === from || (passed.includes(".") && from.endsWith(`.${passed}`)))

/** The host that took a mail in, by the first Received header that names where it came from. */
function receivedBy(received: readonly string[]): string | undefined {
  // Google writes a few of its own above it that say only `by`, one for each step inside.
  const line = received.map(stripComments).find((one) => /^from\s/iu.test(one))
  return /\sby\s+([^\s;]+)/iu.exec(line ?? "")?.[1]?.toLowerCase()
}

/** A quoted string with nothing in it that the header's own grammar uses. */
const PLAIN_QUOTED = /"[^"\\;()\s]*"/gu

/**
 * Whether the header shows that the mail is from this domain: a DMARC pass, or a DKIM or SPF pass
 * for a domain that speaks for it. The header repeats text the sender chose, such as the address
 * the mail came from, and a quoted one may hold `; dmarc=pass`. So a header with anything but
 * plain text in quotes, or with two answers where there can be one, shows nothing.
 */
function provesDomain(header: string, from: string): boolean {
  if (/["\\]/u.test(header.replace(PLAIN_QUOTED, ""))) return false
  const { statements } = readHeader(header)
  const [dmarc, ...others] = statements.filter((one) => one.method === "dmarc")
  const spf = statements.filter((one) => one.method === "spf")
  if (others.length > 0 || spf.length > 1 || dmarc?.result === "fail")
    return false
  const checked = dmarc?.about.get("header.from")
  if (checked !== undefined && domainOf(checked) !== from) return false
  return (
    dmarc?.result === "pass" ||
    statements.some(({ method, result, about }) => {
      const passed =
        method === "spf"
          ? about.get("smtp.mailfrom")
          : (about.get("header.d") ?? about.get("header.i"))
      return (
        method !== "dmarc" &&
        result === "pass" &&
        passed !== undefined &&
        speaksFor(domainOf(passed), from)
      )
    })
  )
}

/**
 * Whether Proton says that a mail came from another Proton account. Proton lets an account write
 * only as itself, and sends such mail without the checks above. Mail from outside always carries
 * the Received line of the host that took it in, with where it came from, and the results of its
 * checks. So the one line of Proton's own, alone, is something nobody outside can bring about,
 * whatever else they write.
 */
const PROTON_INTERNAL =
  /^from mail\.protonmail\.ch by mail\.protonmail\.ch\s*;/iu
const isProtonInternal = ({
  received,
  protonOrigin,
}: Pick<ParsedMessage, "received" | "protonOrigin">): boolean =>
  received.length === 1 &&
  PROTON_INTERNAL.test(received[0] ?? "") &&
  protonOrigin.length === 1 &&
  protonOrigin[0]?.toLowerCase() === "internal"

/** The account a mail was read from: only what its own provider wrote counts. */
export type MailProvider = "gmail" | "proton"

/**
 * Whether the From address of a received mail may be believed. It names one person, no Sender
 * names another, and the provider's own check shows that the mail is from that address's domain.
 * Any doubt is a no, and the mail then opens nothing through who sent it. Forwarded mail and mail
 * from a list get no exception.
 */
export function senderVouched(
  message: Pick<
    ParsedMessage,
    "from" | "sender" | "authenticationResults" | "received" | "protonOrigin"
  >,
  provider: MailProvider
): boolean {
  const [from, ...more] = message.from
  if (from === undefined || more.length > 0) return false
  const key = ({ address }: Mailbox): string => address.toLowerCase()
  if (message.sender.some((one) => key(one) !== key(from))) return false
  const domain = domainOf(from.address)
  if (domain === "" || !from.address.includes("@")) return false
  const [top] = message.authenticationResults
  if (top === undefined)
    return provider === "proton" && isProtonInternal(message)
  const trusted =
    provider === "gmail" ? GMAIL_AUTHSERV_IDS : TRUSTED_AUTHSERV_IDS
  return (
    isTrusted(readHeader(top).authservId, trusted) &&
    isTrusted(receivedBy(message.received) ?? "", trusted) &&
    provesDomain(top, domain)
  )
}
