// Sender authentication from the Authentication-Results header (RFC 8601). Mail passes through
// many hosts and each can add its own header, so a sender can plant one that says everything
// passed. A header counts only when its authserv-id names a host we trust.
//
// A failed check in the topmost header raises a signal on the mail. Only a check that passed, and
// that speaks for the domain of the author, vouches for one (`vouchedAuthor`), and only in a header
// that stands where the host that received the mail puts its own (`verdictsOf`): no verdict is no
// proof.

import { domainToASCII } from "node:url"
import type { ParsedMessage } from "./parse"

export type AuthMethod = "spf" | "dkim" | "dmarc"
export type AuthResults = Partial<Record<AuthMethod, string>>

/**
 * Authserv-ids of the hosts whose verdicts core trusts, matched as a domain or any subdomain of it.
 * Not yet confirmed against a real Bridge (#197): a wrong id here means no verdict is trusted, so
 * no authentication signal is raised and no sender is vouched for. It never trusts a verdict it
 * should not.
 */
export const TRUSTED_AUTHSERV_IDS: readonly string[] = [
  "protonmail.ch",
  "proton.me",
]

/** The host that receives the owner's Gmail, and writes its own verdicts at the top of each mail. */
export const GMAIL_AUTHSERV_IDS: readonly string[] = ["mx.google.com"]

/** Whose mailbox a mail was read from. */
export type MailHost = "gmail" | "proton"

/** The names under which Proton's servers say that they received a mail. */
const PROTON_RECEIVERS: readonly string[] = ["protonmail.ch", "proton.ch"]

/** The same for Google's. Inside Google that is an address of its own network, 10.0.0.0/8 as 6to4. */
const GOOGLE_RECEIVER =
  /^(?:(?:[a-z0-9-]+\.)*google\.com|2002:a[0-9a-f]{2}:[0-9a-f:]+)$/

/** One `method=result` of the header, with the properties that say what was checked. */
interface Statement {
  method: string
  result?: string
  properties: string
}

interface Reading {
  authservId: string
  statements: Statement[]
  /** Every quote and comment ends where it should, so no text in one can pass for a statement. */
  sound: boolean
}

const STATEMENT =
  /^([a-z0-9-]+)(?:\s*\/\s*\d+)?(?:\s*=\s*([a-z0-9-]+))?([\s\S]*)$/i

/**
 * The parts of a header between its semicolons, without its comments (RFC 5322), which may nest and
 * may sit anywhere. `escapes` is whether a backslash takes the meaning from the character after it.
 */
function partsOf(
  value: string,
  escapes: boolean
): { parts: string[]; sound: boolean } {
  const parts = [""]
  const add = (text: string): void => {
    parts.push(`${parts.pop() ?? ""}${text}`)
  }
  let depth = 0
  let quoted = false
  let sound = true
  for (let i = 0; i < value.length; i++) {
    const char = value.charAt(i)
    if (escapes && char === "\\" && (quoted || depth > 0)) {
      i += 1
      if (i === value.length) sound = false
      if (depth === 0) add(value.slice(i - 1, i + 1))
    } else if (depth > 0) {
      if (char === "(") depth += 1
      else if (char === ")") depth -= 1
      // The host writes the envelope sender into its comments. One with a quote in it may hold a
      // bracket too, and then the comment ends inside the address.
      else if (char === '"') sound = false
    } else if (char === '"') {
      quoted = !quoted
      add(char)
    } else if (quoted) add(char)
    else if (char === "(") depth = 1
    else if (char === ";") parts.push("")
    else {
      if (char === ")") sound = false
      add(char)
    }
  }
  return {
    parts: parts.map((part) => part.trim()),
    sound: sound && !quoted && depth === 0,
  }
}

/** Reads the header into statements. */
function readHeader(value: string, escapes = true): Reading {
  const { parts, sound } = partsOf(value, escapes)
  const [head = "", ...statements] = parts
  return {
    authservId: (head.split(/\s+/)[0] ?? "").toLowerCase(),
    statements: statements.flatMap((text) => {
      const [, method, result, properties = ""] = STATEMENT.exec(text) ?? []
      return method === undefined
        ? []
        : {
            method: method.toLowerCase(),
            ...(result === undefined ? {} : { result: result.toLowerCase() }),
            properties,
          }
    }),
    sound,
  }
}

function isMethod(value: string): value is AuthMethod {
  return value === "spf" || value === "dkim" || value === "dmarc"
}

function resultsOf({ statements }: Reading): AuthResults {
  const results: AuthResults = {}
  for (const { method, result } of statements) {
    if (result === undefined || !isMethod(method)) continue
    // A message can carry several DKIM signatures; one that verifies is enough.
    if (method === "dkim" && results.dkim === "pass") continue
    results[method] = result
  }
  return results
}

export function parseAuthenticationResults(
  value: string,
  escapes = true
): {
  authservId: string
  results: AuthResults
} {
  const reading = readHeader(value, escapes)
  return { authservId: reading.authservId, results: resultsOf(reading) }
}

const trusts = (
  authservId: string,
  trustedAuthservIds: readonly string[]
): boolean =>
  trustedAuthservIds.some(
    (t) => authservId === t || authservId.endsWith(`.${t}`)
  )

/**
 * The verdicts of the trusted Authentication-Results header, or undefined when the topmost header
 * is missing or comes from a host that is not trusted. `headers` are in message order, top first.
 */
export function trustedAuthResults(
  headers: readonly string[],
  trustedAuthservIds: readonly string[] = TRUSTED_AUTHSERV_IDS,
  escapes = true
): AuthResults | undefined {
  const top = headers[0]
  if (top === undefined) return undefined
  const { authservId, results } = parseAuthenticationResults(top, escapes)
  return trusts(authservId, trustedAuthservIds) ? results : undefined
}

/**
 * The checks that failed, by the trusted header. Not every host escapes what it quotes, so a header
 * is read both ways, and a check that failed in either has failed.
 */
export function failedChecks(
  headers: readonly string[],
  trustedAuthservIds?: readonly string[]
): AuthMethod[] {
  const readings = [true, false].map((escapes) =>
    trustedAuthResults(headers, trustedAuthservIds, escapes)
  )
  return (["spf", "dkim", "dmarc"] as const).filter((method) =>
    readings.some((results) => results?.[method] === "fail")
  )
}

/** The one host that says in a Received header that it took the mail, in lower case, or nothing. */
function receiverOf(received: string): string {
  const { parts, sound } = partsOf(received, true)
  const [by, ...more] = (parts[0] ?? "").matchAll(/(?:^|\s)by\s+(\S+)/gi)
  return sound && more.length === 0 ? (by?.[1] ?? "").toLowerCase() : ""
}

type Headers = ParsedMessage["headers"]
type HeaderLine = Headers[number]

const isResults = ({ key }: HeaderLine): boolean =>
  key === "authentication-results"
const isReceived = ({ key }: HeaderLine): boolean => key === "received"

/**
 * Gmail writes one header, above all that came with the mail, and its own servers' Received headers
 * above that one.
 */
function gmailVerdicts(headers: Headers): string[] {
  const place = headers.findIndex(
    (header) =>
      isResults(header) &&
      trusts(readHeader(header.value).authservId, GMAIL_AUTHSERV_IDS)
  )
  if (place === -1) return []
  const above = headers.slice(0, place).filter(isReceived)
  return above.length > 0 &&
    above.every(({ value }) => GOOGLE_RECEIVER.test(receiverOf(value)))
    ? headers.slice(place, place + 1).map(({ value }) => value)
    : []
}

/** Proton writes one header for each check, one after the other right above its Received header. */
function protonVerdicts(headers: Headers): string[] {
  const start = headers.findIndex(isResults)
  const received = headers.findIndex(isReceived)
  if (start === -1 || received < start) return []
  const run = headers.slice(start, received)
  return run.every(isResults) &&
    trusts(receiverOf(headers[received]?.value ?? ""), PROTON_RECEIVERS)
    ? run.map(({ value }) => value)
    : []
}

/**
 * The Authentication-Results headers that the host wrote as it received the mail. None when they do
 * not stand where that host puts them: one that came with the mail says nothing.
 */
const verdictsOf = (headers: Headers, host: MailHost): string[] =>
  host === "gmail" ? gmailVerdicts(headers) : protonVerdicts(headers)

export const domainOf = (address: string): string =>
  address
    .slice(address.lastIndexOf("@") + 1)
    .toLowerCase()
    .replace(/\.$/, "")

/** What a domain is written with: letters of any script, digits, hyphens and dots. */
const DOMAIN_TEXT = /^[\p{L}\p{M}0-9.-]+$/u
/** A host name with a dot in it. A last part that begins with a digit is a network address. */
const HOST_NAME =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/

/** A domain in the ASCII form it is registered in, or undefined for text that names none. */
export function asciiDomain(text: string): string | undefined {
  const ascii = DOMAIN_TEXT.test(text) ? domainToASCII(text) : ""
  return HOST_NAME.test(ascii) ? ascii : undefined
}

/**
 * An address with its domain in ASCII form, or undefined when its domain is none or its local part
 * is not in plain ASCII: letters of another script can look like those of someone else.
 */
export function asciiAddress(address: string): string | undefined {
  const domain = asciiDomain(domainOf(address))
  const local = address.slice(0, address.lastIndexOf("@"))
  return domain === undefined || !/^[!-~]+$/.test(local)
    ? undefined
    : `${local}@${domain}`
}

const TOKENS = /(?:"(?:\\[\s\S]|[^"\\])*"|[^\s"])+/g

/** The one domain that a property of a statement names, or undefined when it names none or several. */
function propertyDomain(
  { properties }: Statement,
  name: string
): string | undefined {
  const [value, ...more] = (properties.match(TOKENS) ?? []).flatMap((token) =>
    token.toLowerCase().startsWith(`${name}=`)
      ? token.slice(name.length + 1)
      : []
  )
  if (value === undefined || more.length > 0) return undefined
  // Gmail quotes an address with special characters in it as a whole.
  const quoted = /^"((?:\\[\s\S]|[^"\\])*)"$/.exec(value)?.[1]
  return asciiDomain(domainOf(quoted?.replace(/\\([\s\S])/g, "$1") ?? value))
}

/**
 * Whether a check of `checked` speaks for mail from `domain`: the same domain, or one it is in. The
 * other way round says nothing. `shop.host.example` may belong to a customer of `host.example`, and
 * telling the two apart takes the public suffix list, which eido does not have.
 */
const speaksFor = (checked: string | undefined, domain: string): boolean =>
  checked !== undefined &&
  (domain === checked || domain.endsWith(`.${checked}`))

/**
 * The author of a mail, with their domain in ASCII form, when the host that received it says that their domain is behind it: DMARC
 * passed for it, or, where the domain has no DMARC policy, a DKIM signature or the SPF check of the
 * envelope sender passed for it. Undefined for anything else, a header that is not well formed
 * among it.
 */
export function vouchedAuthor(
  { author, headers }: Pick<ParsedMessage, "author" | "headers">,
  host: MailHost
): string | undefined {
  const trusted = host === "gmail" ? GMAIL_AUTHSERV_IDS : TRUSTED_AUTHSERV_IDS
  const address = author === undefined ? undefined : asciiAddress(author)
  const readings = verdictsOf(headers, host).map((value) => readHeader(value))
  if (
    address === undefined ||
    readings.some(
      ({ sound, authservId }) => !sound || !trusts(authservId, trusted)
    )
  )
    return undefined
  const domain = domainOf(address)
  const of = (method: AuthMethod): Statement[] =>
    readings
      .flatMap(({ statements }) => statements)
      .filter((statement) => statement.method === method)
  const passed = (statement: Statement, checked: string | undefined): boolean =>
    statement.result === "pass" && speaksFor(checked, domain)
  // "none" is a domain without a policy, which some hosts say and others leave out.
  const dmarc = of("dmarc").filter(({ result }) => result !== "none")
  const vouched =
    dmarc.length > 0
      ? dmarc.every((one) => passed(one, propertyDomain(one, "header.from")))
      : of("dkim").some((one) =>
          passed(
            one,
            // The signer is `d`. `i` is in it or below it, and is all that Gmail writes.
            /(?:^|\s)header\.d=/i.test(one.properties)
              ? propertyDomain(one, "header.d")
              : propertyDomain(one, "header.i")
          )
        ) ||
        of("spf").some((one) =>
          passed(one, propertyDomain(one, "smtp.mailfrom"))
        )
  return vouched ? address : undefined
}
