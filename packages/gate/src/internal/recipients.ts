import { domainToASCII } from "node:url"
import type { Intent } from "@eido/schemas"
import { plainDomain } from "./assistant/email-rules"

// Who an email or an invitation goes to. The owner approves a list of addresses, and a mail
// library reads each entry of it as a header, where a comma or a line break starts another
// recipient. So an entry has to be exactly one bare address, or the gate takes none of it.

// RFC 5322's dot-atom. Wider than `plainAddress`, which decides who may be written to unasked:
// the reply address of a real sender may be long or hold a `/` or a `#`.
const LOCAL =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i

/** Whether the text is one bare `name@domain`, an international domain written as `xn--`. */
export function isOneAddress(text: string): boolean {
  const at = text.lastIndexOf("@")
  return (
    LOCAL.test(text.slice(0, Math.max(at, 0))) &&
    plainDomain(text.slice(at + 1)) !== undefined
  )
}

/** The recipient entries of an email or calendar intent that are not one address, by their path. */
export function recipientErrors(intent: Intent): string[] {
  if (!/^(?:email|calendar)\./.test(intent.kind)) return []
  const args: Readonly<Record<string, unknown>> = { ...intent.args }
  return ["to", "cc", "bcc", "guests"].flatMap((field) => {
    const entries = args[field]
    if (!Array.isArray(entries)) return []
    return entries.flatMap((entry, index) =>
      typeof entry === "string" && isOneAddress(entry)
        ? []
        : [`$.args.${field}[${String(index)}]: must be one bare email address`]
    )
  })
}

/**
 * The address with an international domain in its `xn--` form. The library that parses mail shows
 * the domain in its own alphabet, while the owner approved it as it is sent.
 */
export function withAsciiDomain(address: string): string {
  const at = address.lastIndexOf("@")
  const ascii = domainToASCII(address.slice(at + 1))
  return at < 1 || ascii === "" || !/[^ -~]/.test(address.slice(at + 1))
    ? address
    : `${address.slice(0, at)}@${ascii}`
}
