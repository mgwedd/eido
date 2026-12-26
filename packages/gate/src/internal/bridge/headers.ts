// What the gate reads from a message's headers to know it again: its Message-ID, the id Bridge
// gives it, and its sender. The rest of a message is core's to parse.

/** An id longer than this is left out (the schema's cap). */
const MAX_INTERNAL_ID_LENGTH = 256
/** An address longer than this is no sender (the schema's cap). */
const MAX_ADDRESS_LENGTH = 320

/**
 * The value of the first line of this name in a header block, unfolded. `line` starts at
 * `(?:^|\r?\n)`, never with `m`: that also takes what follows a lone CR or a U+2028 in someone's
 * value for a new line.
 */
function firstHeader(
  headers: Buffer | undefined,
  line: RegExp
): string | undefined {
  const value = line
    .exec(headers?.toString("utf8") ?? "")?.[1]
    ?.replace(/\r?\n/g, "")
    .trim()
  return value === "" ? undefined : value
}

/** The value of the first Message-ID line in a header block, unfolded. */
export const messageIdOf = (headers: Buffer | undefined) =>
  firstHeader(
    headers,
    /(?:^|\r?\n)message-id[ \t]*:([^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)/i
  )

/**
 * The id Proton gives a message, from the header Bridge adds. Bridge takes a header of this name
 * that the sender wrote away and puts its own above every header the message came with, so only
 * the first one counts, and only as Bridge writes it (no space before the colon, one word).
 */
export function internalIdOf(headers: Buffer | undefined): string | undefined {
  const value = firstHeader(
    headers,
    /(?:^|\r?\n)x-pm-internal-id:([^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)/i
  )
  return value !== undefined &&
    value.length <= MAX_INTERNAL_ID_LENGTH &&
    /^[\x21-\x7e]+$/.test(value)
    ? value
    : undefined
}

/**
 * The address in From, in lower case; empty when it names none. With several, the first is the
 * sender. A display name is never taken for an address, and the name of a group is skipped.
 */
export function senderOf(
  from: readonly { address?: string | undefined }[] | undefined
): string {
  const address = from?.find((entry) => (entry.address ?? "") !== "")?.address
  return address === undefined || address.length > MAX_ADDRESS_LENGTH
    ? ""
    : address.toLowerCase()
}
