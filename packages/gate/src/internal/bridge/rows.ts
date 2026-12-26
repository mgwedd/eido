import type { FetchMessageObject, ImapFlow } from "imapflow"
import { BridgeError, cannotOpen } from "./errors"
import { internalIdOf, messageIdOf, senderOf } from "./headers"

// Who a message is from and where it is, read from the selected folder without its content.

export type Row = {
  uid: number
  /** The folder's UIDVALIDITY when it was read: with another one, the UID means another message. */
  uidValidity: string
  /** The id Proton gives it. Undefined when Bridge set none or could not read the message. */
  id: string | undefined
  messageId: string | undefined
  /** The Message-ID as the envelope has it, which Bridge can list without opening the message. */
  envelopeId: string
  from: string
  date: string | null
  seen: boolean
  starred: boolean
  /** Bridge refused to read its headers, so nothing here says which message it is. */
  unreadable: boolean
}

/** Messages named in one FETCH. Bridge opens the stored message for each one's headers. */
const PAGE = 250

/**
 * Numbers as an IMAP set, rising and each once, runs shortened: 1:3,7. Bridge gives out the new
 * UIDs of a move in the order it was asked, and reports them sorted.
 */
export function imapSet(unordered: Iterable<number>): string {
  const numbers = [...new Set(unordered)].sort((a, b) => a - b)
  const parts: string[] = []
  for (let at = 0; at < numbers.length; at += 1) {
    const first = numbers[at] ?? 0
    let last = first
    while (numbers[at + 1] === last + 1) {
      at += 1
      last += 1
    }
    parts.push(first === last ? String(first) : `${first}:${last}`)
  }
  return parts.join(",")
}

/** When Bridge says the message arrived, which its sender cannot choose, or null. */
function arrived(date: Date | string | undefined): string | null {
  const parsed = new Date(date ?? Number.NaN)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

function row(
  message: FetchMessageObject,
  uidValidity: string,
  unreadable: boolean
): Row {
  if (message.flags === undefined)
    throw new BridgeError("bridge_error", "Bridge sent no flags")
  return {
    uid: message.uid,
    uidValidity,
    id: internalIdOf(message.headers),
    messageId: messageIdOf(message.headers),
    envelopeId: message.envelope?.messageId ?? "",
    from: senderOf(message.envelope?.from),
    date: arrived(message.internalDate),
    seen: message.flags.has("\\Seen"),
    starred: message.flags.has("\\Flagged"),
    unreadable,
  }
}

/**
 * The messages at these UIDs (or places, with `by: "place"`), in UID order; one that is not there
 * is left out. The numbers must rise. One message Bridge cannot open fails the whole FETCH, so a
 * refused one is asked again in halves, and that message comes back as `unreadable`.
 */
export async function readRows(
  client: ImapFlow,
  numbers: readonly number[],
  by: "uid" | "place" = "uid"
): Promise<Row[]> {
  if (numbers.length > PAGE) {
    const rows: Row[] = []
    for (let at = 0; at < numbers.length; at += PAGE)
      rows.push(...(await readRows(client, numbers.slice(at, at + PAGE), by)))
    return rows
  }
  if (numbers.length === 0) return []
  if (client.mailbox === false)
    throw new BridgeError("bridge_error", "Bridge opened no folder")
  const uidValidity = String(client.mailbox.uidValidity)
  const fetch = (headers: boolean) =>
    client.fetchAll(
      imapSet(numbers),
      {
        uid: true,
        flags: true,
        envelope: true,
        internalDate: true,
        // BODY.PEEK, so no read flag changes.
        ...(headers ? { headers: ["message-id", "x-pm-internal-id"] } : {}),
      },
      { uid: by === "uid" }
    )
  try {
    return (
      (await fetch(true))
        // A change of flags elsewhere can arrive as a row of its own, with no headers.
        .filter((message) => message.headers !== undefined)
        .map((message) => row(message, uidValidity, false))
        .sort((a, b) => a.uid - b.uid)
    )
  } catch (error) {
    if (!cannotOpen(error)) throw error
  }
  if (numbers.length === 1)
    return (await fetch(false)).map((message) =>
      row(message, uidValidity, true)
    )
  const half = Math.ceil(numbers.length / 2)
  return [
    ...(await readRows(client, numbers.slice(0, half), by)),
    ...(await readRows(client, numbers.slice(half), by)),
  ]
}
