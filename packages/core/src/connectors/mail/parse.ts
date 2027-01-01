import { addressParser } from "postal-mime"
import type { Address, Header, PostalMimeOptions } from "postal-mime"
import { hidesText, htmlHidesText } from "./hidden-text"
import { htmlToText, stripInvisible } from "./html-text"
import { attachmentLines, headerLines } from "./message-lines"
import type { Mailbox, ParsedAttachment, ParsedMessage } from "./message"
import { parseWithText } from "./plain-text"

export type { Mailbox, ParsedAttachment, ParsedMessage } from "./message"

// Raw bytes from the gate are untrusted mail. postal-mime does the MIME work (multipart, transfer
// encodings, charsets, headers); this file only shapes its result for the index.

function mailboxes(addresses: Address[] | Address | undefined): Mailbox[] {
  const list = addresses === undefined ? [] : [addresses].flat()
  return list.flatMap((a) =>
    a.group !== undefined
      ? mailboxes(a.group)
      : [{ ...(a.name === "" ? {} : { name: a.name }), address: a.address }]
  )
}

/**
 * Puts a comma between two `<…>` that have none. A sender's place holds one, and the parser would
 * read the first as the only one and take the rest for text. What stands in quotes or in a comment
 * is text; a quote or a comment that never ends is neither.
 */
function apart(value: string): string {
  let out = ""
  let quoted = false
  let depth = 0
  let opened = 0
  let named = false
  for (let at = 0; at < value.length; at++) {
    const char = value.charAt(at)
    if (quoted || depth > 0) {
      if (char === "\\") {
        out += char + value.charAt(++at)
        continue
      }
      if (quoted) quoted = char !== '"'
      else if (char === "(") depth++
      else if (char === ")") depth--
    } else if (char === '"' || char === "(") {
      opened = at
      if (char === "(") depth = 1
      else quoted = true
    } else if (char === "," || char === ";") named = false
    else if (char === "<") {
      if (named) out += ","
      named = true
    }
    out += char
  }
  if (!quoted && depth === 0) return out
  const plain =
    value.slice(0, opened) + value.slice(opened).replace(/["()\\]/gu, " ")
  return plain.split("<").length > 2 ? apart(plain) : value
}

/** The topmost of the headers with this name and those that follow it without another between. */
function topmostBlock(headers: readonly Header[], key: string): string[] {
  const start = headers.findIndex((header) => header.key === key)
  if (start === -1) return []
  const after = headers.slice(start)
  const end = after.findIndex((header) => header.key !== key)
  return after.slice(0, end === -1 ? undefined : end).map(({ value }) => value)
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
  const { email, text } = await parseWithText(raw, options)
  const valuesOf = (key: string): string[] =>
    email.headers
      .filter((header) => header.key === key)
      .map(({ value }) => value)
  // postal-mime's own `from` and `sender` are the first mailbox of the first header only.
  const everyone = (key: string): Mailbox[] =>
    valuesOf(key).flatMap((value) => mailboxes(addressParser(apart(value))))
  return {
    ...(email.messageId === undefined ? {} : { messageId: email.messageId }),
    ...(email.inReplyTo === undefined ? {} : { inReplyTo: email.inReplyTo }),
    references: (email.references ?? "").split(/\s+/).filter((r) => r !== ""),
    subject: stripInvisible(email.subject ?? ""),
    ...(email.date === undefined ? {} : { date: email.date }),
    from: everyone("from"),
    sender: everyone("sender"),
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
    authenticationResults: topmostBlock(
      email.headers,
      "authentication-results"
    ),
    received: valuesOf("received"),
    protonOrigin: valuesOf("x-pm-origin"),
    ...(email.html === undefined ? {} : { html: email.html }),
    text: stripInvisible(text).trim(),
    hiddenText:
      hidesText(email.subject ?? "") ||
      hidesText(text) ||
      htmlHidesText(email.html ?? ""),
    attachments: email.attachments.map((a, index) => ({
      filename: a.filename ?? `attachment-${index + 1}`,
      mime: a.mimeType,
      content: bytes(a.content),
    })),
  }
}

/**
 * What reads mail here: the version of postal-mime, and a number of our own. Raise the number with a
 * change after which a message that could not be read might be. Each such message is then read once
 * more (`unread.ts`).
 */
export const MAIL_PARSER = "postal-mime 4.0.8, eido 1"

/** The kind of a message whose text could not be read. No part of Eido takes it for mail to act on. */
export const UNREAD_MIME = "application/x-eido-mail-not-read"
const UNREAD_TEXT =
  "eido could not read this message. Open it in your mail app."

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
export async function readMessage(
  raw: Uint8Array,
  options?: PostalMimeOptions
): Promise<ReadMessage> {
  try {
    return { parsed: await parseMessage(raw, options), mime: "message/rfc822" }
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

/** A message can bring many others, so each is read less deep than one that came by itself. */
const ATTACHED_LIMITS = { maxPartCount: 500, maxRfc822NestingDepth: 2 }

/** The attachment's text, or null for a type that is not text. Never executes or renders anything. */
export async function attachmentText(
  attachment: ParsedAttachment
): Promise<string | null> {
  if (!isTextMime(attachment.mime)) return null
  if (attachment.mime === "message/rfc822") {
    const { parsed } = await readMessage(attachment.content, ATTACHED_LIMITS)
    const names = attachmentLines(parsed)
    return [
      ...headerLines(parsed),
      "",
      parsed.text,
      ...(names.length === 0 ? [] : ["", ...names]),
    ].join("\n")
  }
  const text = new TextDecoder("utf-8").decode(attachment.content)
  return attachment.mime === "text/html"
    ? htmlToText(text)
    : stripInvisible(text)
}

export function isPdfMime(mime: string): boolean {
  return mime === "application/pdf"
}
