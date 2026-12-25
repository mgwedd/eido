// Synthetic mail for the look_replies job: one email eido sent and what came back to it.
import type { DatabaseSync } from "node:sqlite"
import { ingestBatch } from "../index/ingest"
import type { IndexedDocument, MailAddressRole } from "../index/ingest"
import type { MailSignalKind } from "../index/mail-signals"
import { sha } from "../ledger/ledger.test-support"
import { createSenderReader } from "../access/senders"
import { ownerAddresses } from "../connectors/mail/sent"
import type { RepliesWanted, ReplySenders } from "./find-replies"

export const OWNER = "owner@example.com"
export const ADA = "ada@example.org"
export const EVE = "eve@example.net"
export const SINCE = "2030-03-01T09:00:00.000Z"
export const CONVERSATION = "11111111-1111-4111-8111-111111111111"

/** The id a letter's Message-ID header holds. */
export const mid = (id: string): string => `<${id}@mail.example.org>`

export interface Letter {
  id: string
  from?: string | string[]
  replyTo?: string[]
  /** Minutes after SINCE. */
  after?: number
  /** Instead of `after`: the date as stored, or null for none. */
  date?: string | null
  subject?: string
  body?: string
  /** Letter ids its References name; the last is its In-Reply-To. */
  answers?: string[]
  inReplyTo?: string
  messageId?: string | null
  thread?: string
  signals?: MailSignalKind[]
  /** Whether the provider's own check shows its sender's domain; null for mail nobody checked. */
  vouched?: boolean | null
  facts?: Partial<NonNullable<IndexedDocument["mailFacts"]>>
  files?: number
  source?: "gmail" | "proton"
  mailbox?: string | null
}

const at = (after: number): string =>
  new Date(Date.parse(SINCE) + after * 60_000).toISOString()

/** The letter as its connector's sync stores it: a Gmail id, or the Message-ID for Proton Mail. */
function documents(letter: Letter, entityId?: string): IndexedDocument[] {
  const source = letter.source ?? "gmail"
  const messageId =
    letter.messageId === null ? undefined : (letter.messageId ?? mid(letter.id))
  const sourceRef = source === "gmail" ? letter.id : (messageId ?? letter.id)
  const references = (letter.answers ?? []).map(mid)
  const inReplyTo = letter.inReplyTo ?? references.at(-1)
  const role = (name: MailAddressRole, list: string[]) =>
    list.map((address) => ({ role: name, address }))
  const shared = { source, ...(entityId === undefined ? {} : { entityId }) }
  const date = letter.date === undefined ? at(letter.after ?? 60) : letter.date
  return [
    {
      ...shared,
      sha256: sha(letter.id),
      sourceRef,
      mime: "message/rfc822",
      title: letter.subject ?? "Re: Garden plan",
      body: letter.body ?? "Tuesday works.",
      ...(date === null ? {} : { occurredAt: date }),
      headers: {
        ...(messageId === undefined ? {} : { messageId }),
        ...(inReplyTo === undefined ? {} : { inReplyTo }),
        references,
        threadId: letter.thread ?? `t-${letter.id}`,
      },
      addresses: [
        ...role("from", [letter.from ?? ADA].flat()),
        ...role("reply_to", letter.replyTo ?? []),
        ...role("to", [OWNER]),
      ],
      mailFacts: { listUnsubscribe: false, ...letter.facts },
      mailSignals: (letter.signals ?? []).map((kind) => ({
        kind,
        detail: "x",
      })),
      ...(letter.vouched === null
        ? {}
        : { senderVouched: letter.vouched ?? true }),
      ...(letter.mailbox === null
        ? {}
        : { mailboxId: letter.mailbox ?? OWNER }),
    },
    ...Array.from({ length: letter.files ?? 0 }, (_, i) => ({
      ...shared,
      sha256: sha(`${letter.id}#${String(i)}`),
      sourceRef: `${sourceRef}#${String(i)}`,
      mime: "text/plain",
      title: "notes.txt",
      body: "Dolor sit amet.",
      headers: { attachmentOf: sourceRef },
    })),
  ]
}

/** Stores letters through the index's ingest, in the order given. */
export function store(
  db: DatabaseSync,
  letters: Letter[],
  heads: { source: string; sourceRef: string; sha256: null }[] = []
): void {
  ingestBatch(db, {
    connector: "gmail",
    stream: "INBOX",
    documents: letters.flatMap((letter) => documents(letter)),
    heads,
    nextCursor: "c",
  })
}

/** The email eido sent, as the Gmail or Proton Mail sync read it back from the sent mail. */
export const sentLetter = (over: Partial<Letter> = {}): Letter => ({
  id: "sent",
  from: OWNER,
  after: 0,
  subject: "Garden plan",
  body: "Shall we meet about the garden plan?",
  thread: "thread",
  ...over,
})

export const wanted = (over: Partial<RepliesWanted> = {}): RepliesWanted => ({
  id: CONVERSATION,
  connector: "gmail",
  sent: ["sent"],
  since: SINCE,
  people: [ADA],
  closed: [],
  ...over,
})

/** How the owner's accounts and the sender checks read this index. */
export function sendersOf(db: DatabaseSync, own = [OWNER]): ReplySenders {
  const mine = ownerAddresses(db, own)
  return {
    own: mine,
    authorOf: createSenderReader(
      db,
      () => mine,
      () => undefined
    ).authorOf,
  }
}
