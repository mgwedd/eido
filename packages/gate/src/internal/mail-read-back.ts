import { domainToASCII } from "node:url"
import { simpleParser } from "mailparser"
import type { ParsedMail } from "mailparser"
import MailComposer from "nodemailer/lib/mail-composer"

// The owner approves the words of an email, and whoever gets it reads what their mail app makes of
// the message. Those are the same only if the message, built and read back, gives the same words
// (ADR 0023). Gmail's writer reads its own message back (gmail-writers.ts); this is for the rest.

/**
 * An encoded word of RFC 2047, such as "=?utf-8?B?SGk=?=". A mail app shows what it stands for, so
 * a header that holds one reads as something else than what the owner sees.
 */
const ENCODED_WORD = /=\?[^?]{0,200}\?[bq]\?/i

/** The first header field that holds an encoded word, by name. */
export function encodedField(
  fields: Readonly<Record<string, string | readonly string[] | undefined>>
): string | undefined {
  return Object.entries(fields).find(([, value]) =>
    (typeof value === "string" ? [value] : (value ?? [])).some((text) =>
      ENCODED_WORD.test(text)
    )
  )?.[0]
}

/** What the owner approved of one email, as its parts are named in the message. */
export type WrittenMail = {
  to: readonly string[]
  cc?: readonly string[]
  bcc?: readonly string[]
  subject: string
  text: string
}

/** The bare address in "Ada <ada@example.com>", in the spelling it travels in. */
function bareAddress(entry: string): string {
  const address = (/<([^<>]*)>\s*$/.exec(entry)?.[1] ?? entry).trim()
  const at = address.lastIndexOf("@") + 1
  return `${address.slice(0, at)}${domainToASCII(address.slice(at)) || address.slice(at)}`.toLowerCase()
}

function addressesIn(field: ParsedMail["to"]): string[] {
  const groups = field === undefined ? [] : [field].flat()
  return groups.flatMap((group) =>
    group.value.map((entry) => bareAddress(entry.address ?? ""))
  )
}

const sameList = (written: readonly string[] | undefined, read: string[]) =>
  JSON.stringify((written ?? []).map(bareAddress)) === JSON.stringify(read)

/** A long subject is folded over lines, and reading it back makes one space of each run. */
const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim()

/** Line ends travel as CRLF, and a mail app may add or drop the last one. */
const plainText = (text: string) => text.replace(/\r\n?/g, "\n").trimEnd()

/** Whether a mail app would show exactly this email once it is built into a message. */
export async function readsAsWritten(mail: WrittenMail): Promise<boolean> {
  if (encodedField(mail) !== undefined) return false
  const node = new MailComposer({
    to: [...mail.to],
    ...(mail.cc === undefined ? {} : { cc: [...mail.cc] }),
    ...(mail.bcc === undefined ? {} : { bcc: [...mail.bcc] }),
    subject: mail.subject,
    text: mail.text,
    disableFileAccess: true,
    disableUrlAccess: true,
  }).compile()
  node.keepBcc = true
  const read = await simpleParser(await node.build())
  return (
    read.attachments.length === 0 &&
    !read.html &&
    oneLine(read.subject ?? "") === oneLine(mail.subject) &&
    plainText(read.text ?? "") === plainText(mail.text) &&
    sameList(mail.to, addressesIn(read.to)) &&
    sameList(mail.cc, addressesIn(read.cc)) &&
    sameList(mail.bcc, addressesIn(read.bcc))
  )
}
