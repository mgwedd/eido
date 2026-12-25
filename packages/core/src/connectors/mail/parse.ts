import PostalMime from "postal-mime"
import type { Address, PostalMimeOptions } from "postal-mime"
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
  from: Mailbox[]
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
  /** The HTML part as sent, for link checks only; never indexed. */
  html?: string
  /** The text part when there is one, otherwise the HTML part reduced to text. */
  text: string
  attachments: ParsedAttachment[]
}

// Every word of a name is stored to find it by, with the whole name, and an address without a name is
// its own. No address that mail can be sent to is as long.
const MAX_NAME_CHARS = 200
const MAX_ADDRESS_CHARS = 320
const MAX_MAILBOXES = 1000

function mailboxes(addresses: Address[] | Address | undefined): Mailbox[] {
  const list = addresses === undefined ? [] : [addresses].flat()
  return list
    .flatMap((a): Mailbox[] => {
      if (a.group !== undefined) return mailboxes(a.group)
      const name = a.name.slice(0, MAX_NAME_CHARS)
      const address = a.address.length > MAX_ADDRESS_CHARS ? "" : a.address
      return [{ ...(name === "" ? {} : { name }), address }]
    })
    .slice(0, MAX_MAILBOXES)
}

function bytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  return typeof content === "string"
    ? new TextEncoder().encode(content)
    : new Uint8Array(content)
}

/** `options` are postal-mime's own limits (nesting depth, part count); its defaults apply without them. */
export async function parseMessage(
  raw: Uint8Array,
  options?: PostalMimeOptions
): Promise<ParsedMessage> {
  const email = await PostalMime.parse(raw, options)
  const text =
    email.text ?? (email.html === undefined ? "" : htmlToText(email.html))
  return {
    ...(email.messageId === undefined ? {} : { messageId: email.messageId }),
    ...(email.inReplyTo === undefined ? {} : { inReplyTo: email.inReplyTo }),
    references: (email.references ?? "").split(/\s+/).filter((r) => r !== ""),
    subject: stripInvisible(email.subject ?? ""),
    ...(email.date === undefined ? {} : { date: email.date }),
    from: mailboxes(email.from),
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
      .filter((header) => header.key === "authentication-results")
      .map((header) => header.value),
    ...(email.html === undefined ? {} : { html: email.html }),
    text: stripInvisible(text).trim(),
    attachments: email.attachments.map((a, index) => ({
      filename: a.filename ?? `attachment-${index + 1}`,
      mime: a.mimeType,
      content: bytes(a.content),
    })),
  }
}

/** The kind of a message whose text could not be read. No part of Eido takes it for mail to act on. */
export const UNREAD_MIME = "application/x-eido-mail-not-read"
const UNREAD_TEXT =
  "Eido could not read this message. Open it in your mail app."

const MAX_HEAD_BYTES = 256 * 1024
const MAX_HEAD_LINES = 1000

/** The header lines of `raw`, as a message with no body. */
function headOf(raw: Uint8Array): Uint8Array {
  const lines = Buffer.from(raw.subarray(0, MAX_HEAD_BYTES))
    .toString("latin1")
    .split("\n", MAX_HEAD_LINES)
  // Without a blank line there is no telling whether the last one is whole, and it is left out.
  const end = lines.findIndex((line) => line.trim() === "")
  return Buffer.from(`${lines.slice(0, end).join("\n")}\n\n`, "latin1")
}

export type ReadMessage = {
  parsed: ParsedMessage
  /** `message/rfc822`, or `UNREAD_MIME` for one that is known by its headers alone. */
  mime: string
}

/**
 * Reads a message a sync brought in, whatever it holds. One that cannot be parsed, because it nests
 * its parts without end for example, keeps its headers and says so in place of its text: a sync that
 * stopped at it would never read the mail after it.
 */
export async function readMessage(raw: Uint8Array): Promise<ReadMessage> {
  try {
    return { parsed: await parseMessage(raw), mime: "message/rfc822" }
  } catch {
    const parsed = await parseMessage(headOf(raw))
    return {
      parsed: { ...parsed, text: UNREAD_TEXT, attachments: [] },
      mime: UNREAD_MIME,
    }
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
