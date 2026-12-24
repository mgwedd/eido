// Test support for the Mail page: synthetic mail with its headers, and what is known of the inbox.
import type { DatabaseSync } from "node:sqlite"
import type { IndexedDocument } from "../index/index"
import { addDocs, sha } from "../ledger/ledger.test-support"
import { insertObligation } from "../ledger/store"

export const NOW = new Date("2030-03-01T12:00:00.000Z")
export const ME = "me@example.invalid"
export const SECOND = "second@example.invalid"
export const OWNER = { addresses: [ME, SECOND], excludeSenders: [] }

export interface Letter {
  id: string
  /** Null: the mail names no sender. */
  from: string | null
  to?: string[]
  /** The day it was sent, YYYY-MM-DD. Default: the day before NOW. */
  day?: string
  subject?: string
  body?: string
  thread?: string
  name?: string
  /** A newsletter: it names a way to unsubscribe. */
  bulk?: boolean
  source?: "gmail" | "proton"
  mailbox?: string
  /** Its state in the inbox; without one it is not there. */
  inbox?: "unread" | "read"
  /** The name of a file it came with. */
  file?: string
}

/** Stores mail in the order given. */
export function letters(
  db: DatabaseSync,
  entityId: string,
  list: Letter[]
): void {
  addDocs(
    db,
    list.flatMap((letter): IndexedDocument[] => {
      const source = letter.source ?? "gmail"
      const shared = { source, entityId }
      const message: IndexedDocument = {
        ...shared,
        sha256: sha(letter.id),
        sourceRef: letter.id,
        mime: "message/rfc822",
        title: letter.subject ?? "Hello",
        body: letter.body ?? "Lorem ipsum.",
        occurredAt: `${letter.day ?? "2030-02-28"}T08:00:00.000Z`,
        headers: {
          messageId: `<${letter.id}@example.invalid>`,
          threadId: letter.thread ?? `t-${letter.id}`,
        },
        names:
          letter.name === undefined
            ? []
            : [{ role: "from", name: letter.name }],
        addresses: [
          ...(letter.from === null
            ? []
            : [{ role: "from" as const, address: letter.from }]),
          ...(letter.to ?? [ME]).map((address) => ({
            role: "to" as const,
            address,
          })),
        ],
        mailFacts: { listUnsubscribe: letter.bulk ?? false },
        mailboxId: letter.mailbox ?? ME,
      }
      return letter.file === undefined
        ? [message]
        : [
            message,
            {
              ...shared,
              sha256: sha(`${letter.id}#0`),
              sourceRef: `${letter.id}#0`,
              mime: "text/plain",
              title: letter.file,
              body: "Dolor sit amet.",
              headers: { attachmentOf: letter.id },
            },
          ]
    })
  )
  const state = db.prepare(
    "INSERT INTO mail_inbox_state (source, mailbox_id, source_ref, unread) VALUES (?, ?, ?, ?)"
  )
  for (const { id, source, mailbox, inbox } of list)
    if (inbox !== undefined)
      state.run(
        source ?? "gmail",
        mailbox ?? ME,
        id,
        inbox === "unread" ? 1 : 0
      )
}

/** Says that the inbox of a mailbox was read back to a day; by default after the mail was stored. */
export function inboxRead(
  db: DatabaseSync,
  mailbox = ME,
  source = "gmail",
  since = "2029-01-01",
  readAt = NOW.toISOString()
): void {
  db.prepare(
    "INSERT INTO mail_inbox_reads (source, mailbox_id, since, read_at) VALUES (?, ?, ?, ?)"
  ).run(source, mailbox, since, readAt)
}

/** An open owed reply on a letter; returns the obligation's id. */
export const owed = (
  db: DatabaseSync,
  entityId: string,
  id: string,
  party?: string
): Promise<number> =>
  insertObligation(db, {
    entityId,
    action: "Reply",
    status: "open",
    docId: sha(id),
    span: { start: 0, end: 5 },
    direction: "owed",
    threadId: `key-${id}`,
    anchorMessageId: `<${id}@example.invalid>`,
    ...(party === undefined ? {} : { party }),
  })

/** An open obligation on a document, due on a day. */
export const due = (
  db: DatabaseSync,
  entityId: string,
  id: string,
  dueAt: string,
  action = "Pay the invoice"
): Promise<number> =>
  insertObligation(db, {
    entityId,
    action,
    status: "open",
    docId: sha(id),
    span: { start: 0, end: 5 },
    dueAt,
  })
