import PostalMime, { addressParser } from "postal-mime"
import type { Address, Header, PostalMimeOptions } from "postal-mime"
import { parseAddress } from "../../propose/draft-recipients"
import { htmlToText, stripInvisible } from "./html-text"

// Raw bytes from the gate are untrusted mail. postal-mime does the MIME work (multipart, transfer
// encodings, charsets, headers); this file only shapes its result for the index.

export type Mailbox = { name?: string; address: string }

export type ParsedAttachment = {
  filename: string
  mime: string
  content: Uint8Array
}

export type ParsedMessage = {
  messageId?: string
  inReplyTo?: string
  references: string[]
  subject: string
  date?: string
  /** Of the first From header alone, for what is shown. `author` is the one to rely on. */
  from: Mailbox[]
  /** The address in the From header, in lower case, when there is one header with one address. */
  author?: string
  replyTo: Mailbox[]
  to: Mailbox[]
  cc: Mailbox[]
  bcc: Mailbox[]
  /** Mail headers used for deterministic delivery automation filtering. */
  listUnsubscribe: boolean
  autoSubmitted?: string
  precedence?: string
  /** Every Authentication-Results header, in message order, top first. */
  authenticationResults: string[]
  /** Those of them that the receiving host wrote as the mail came in (`verdictsOf`). */
  verdicts: string[]
  /** The HTML part as sent, for link checks only; never indexed. */
  html?: string
  /** The text part when there is one, otherwise the HTML part reduced to text. */
  text: string
  attachments: ParsedAttachment[]
}

function mailboxes(addresses: Address[] | Address | undefined): Mailbox[] {
  const list = addresses === undefined ? [] : [addresses].flat()
  return list.flatMap((a) =>
    a.group !== undefined
      ? mailboxes(a.group)
      : [{ ...(a.name === "" ? {} : { name: a.name }), address: a.address }]
  )
}

function bytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  return typeof content === "string"
    ? new TextEncoder().encode(content)
    : new Uint8Array(content)
}

/**
 * Who a mail says it is from, or null when it does not name one address. Both readers have to
 * agree: one takes the first address of several without a comma, the other the last one with a name.
 */
function authorOf(headers: readonly Header[]): string | null {
  const [from, ...more] = headers.filter(({ key }) => key === "from")
  return from === undefined ||
    more.length > 0 ||
    addressParser(from.value).length !== 1
    ? null
    : parseAddress(from.value)
}

const AUTHENTICATION_RESULTS = "authentication-results"

/**
 * The Authentication-Results headers of the host that received the mail last. Proton writes one for
 * each check, one after the other and right above its own Received header, below which everything
 * came with the mail. Anywhere else only the topmost one is surely the host's.
 */
function verdictsOf(headers: readonly Header[]): string[] {
  const start = headers.findIndex(({ key }) => key === AUTHENTICATION_RESULTS)
  if (start === -1) return []
  const rest = headers.slice(start)
  const length = rest.findIndex(({ key }) => key !== AUTHENTICATION_RESULTS)
  return rest
    .slice(0, rest[length]?.key === "received" ? length : 1)
    .map(({ value }) => value)
}

/** `options` are postal-mime's own limits (nesting depth, part count); its defaults apply without them. */
export async function parseMessage(
  raw: Uint8Array,
  options?: PostalMimeOptions
): Promise<ParsedMessage> {
  const email = await PostalMime.parse(raw, options)
  const author = authorOf(email.headers)
  const text =
    email.text ?? (email.html === undefined ? "" : htmlToText(email.html))
  return {
    ...(email.messageId === undefined ? {} : { messageId: email.messageId }),
    ...(email.inReplyTo === undefined ? {} : { inReplyTo: email.inReplyTo }),
    references: (email.references ?? "").split(/\s+/).filter((r) => r !== ""),
    subject: stripInvisible(email.subject ?? ""),
    ...(email.date === undefined ? {} : { date: email.date }),
    from: mailboxes(email.from),
    ...(author === null ? {} : { author }),
    replyTo: mailboxes(email.replyTo),
    to: mailboxes(email.to),
    cc: mailboxes(email.cc),
    bcc: mailboxes(email.bcc),
    listUnsubscribe: email.headers.some(
      (header) => header.key === "list-unsubscribe"
    ),
    ...(() => {
      const value = email.headers.find(
        (header) => header.key === "auto-submitted"
      )?.value
      return value === undefined ? {} : { autoSubmitted: value }
    })(),
    ...(() => {
      const value = email.headers.find(
        (header) => header.key === "precedence"
      )?.value
      return value === undefined ? {} : { precedence: value }
    })(),
    authenticationResults: email.headers
      .filter((header) => header.key === AUTHENTICATION_RESULTS)
      .map((header) => header.value),
    verdicts: verdictsOf(email.headers),
    ...(email.html === undefined ? {} : { html: email.html }),
    text: stripInvisible(text).trim(),
    attachments: email.attachments.map((a, index) => ({
      filename: a.filename ?? `attachment-${index + 1}`,
      mime: a.mimeType,
      content: bytes(a.content),
    })),
  }
}

const TEXT_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/x-yaml",
  "application/csv",
  "message/rfc822",
])

export function isTextMime(mime: string): boolean {
  return mime.startsWith("text/") || TEXT_TYPES.has(mime)
}

/** The attachment's text, or null for a type that is not text. Never executes or renders anything. */
export function attachmentText(attachment: ParsedAttachment): string | null {
  if (!isTextMime(attachment.mime)) return null
  const text = new TextDecoder("utf-8").decode(attachment.content)
  return attachment.mime === "text/html"
    ? htmlToText(text)
    : stripInvisible(text)
}

export function isPdfMime(mime: string): boolean {
  return mime === "application/pdf"
}
