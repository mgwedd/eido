import { stripInvisible } from "./html-text"
import type { Mailbox, ParsedMessage } from "./message"

function mailboxList(list: Mailbox[]): string {
  return list
    .map((m) => (m.name === undefined ? m.address : `${m.name} <${m.address}>`))
    .join(", ")
}

/** Untrusted names and values on one line: no line breaks, no invisible characters. */
function oneLine(value: string): string {
  return stripInvisible(value).replace(/[\r\n]+/g, " ")
}

/** What a message is about, one field to a line. */
export function headerLines(message: ParsedMessage): string[] {
  return [
    `Subject: ${oneLine(message.subject)}`,
    ...(
      [
        ["From", message.from],
        ["To", message.to],
        ["Cc", message.cc],
      ] as const
    ).flatMap(([name, list]) =>
      list.length === 0 ? [] : [`${name}: ${oneLine(mailboxList(list))}`]
    ),
    ...(message.date === undefined ? [] : [`Date: ${oneLine(message.date)}`]),
  ]
}

/** What came with a message, by name only. */
export function attachmentLines(message: ParsedMessage): string[] {
  return message.attachments.map(
    (a) =>
      `Attachment: ${oneLine(a.filename)} (${oneLine(a.mime)}, ${String(a.content.length)} bytes)`
  )
}
