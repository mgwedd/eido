import { domainToASCII } from "node:url"

// Mail addresses as they are compared: with their domain in the ASCII form it is registered in.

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

/**
 * An address with its domain in ASCII form, or undefined when its domain is none or its local part
 * is not in plain ASCII: letters of another script can look like those of someone else.
 */
export function asciiAddress(address: string): string | undefined {
  const domain = domainOf(address)
  const ascii = DOMAIN_TEXT.test(domain) ? domainToASCII(domain) : ""
  const local = address.slice(0, address.lastIndexOf("@"))
  return HOST_NAME.test(ascii) && /^[!-~]+$/.test(local)
    ? `${local}@${ascii}`
    : undefined
}
