// Synthetic mail for context tests: invented names, example.invalid addresses, filler text.
import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { ingestBatch } from "../index/ingest"
import type { IndexedDocument } from "../index/ingest"
import type { MailSignal } from "../index/mail-signals"

export const sha = (s: string): string =>
  createHash("sha256").update(s).digest("hex")

const PEOPLE = ["Ada Quill", "Bram Oster", "Cleo Varn", "Dov Pellam"]
const FILLER =
  "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua."

const address = (name: string): string =>
  `${name.toLowerCase().replace(" ", ".")}@example.invalid`

export interface MailSpec {
  id: string
  date: string
  subject?: string
  body: string
  from?: string
  to?: string[]
  messageId?: string
  inReplyTo?: string
  references?: string[]
  threadId?: string
  signals?: MailSignal[]
  /** The account the message was synced from. Default: one shared account. */
  mailboxId?: string
}

export function mail(spec: MailSpec): IndexedDocument {
  const from = spec.from ?? "Ada Quill"
  const to = spec.to ?? ["Bram Oster"]
  return {
    sha256: sha(spec.id),
    source: "gmail",
    sourceRef: spec.id,
    mime: "message/rfc822",
    title: spec.subject ?? "Quarterly plan",
    body: spec.body,
    occurredAt: spec.date,
    headers: {
      messageId: spec.messageId ?? `<${spec.id}@example.invalid>`,
      ...(spec.inReplyTo === undefined ? {} : { inReplyTo: spec.inReplyTo }),
      ...(spec.references === undefined ? {} : { references: spec.references }),
      ...(spec.threadId === undefined ? {} : { threadId: spec.threadId }),
    },
    addresses: [
      { role: "from", address: address(from) },
      ...to.map((n) => ({ role: "to" as const, address: address(n) })),
    ],
    mailboxId: spec.mailboxId ?? "owner@example.invalid",
    ...(spec.signals === undefined ? {} : { mailSignals: spec.signals }),
    // Shown to be from its sender, as nearly all real mail is.
    senderVouched: true,
  }
}

export function attachment(
  id: string,
  parentRef: string,
  body: string
): IndexedDocument {
  return {
    sha256: sha(id),
    source: "gmail",
    sourceRef: `${parentRef}#0`,
    mime: "text/plain",
    title: `${id}.txt`,
    body,
    headers: { attachmentOf: parentRef },
  }
}

export function ingest(db: DatabaseSync, documents: IndexedDocument[]): void {
  ingestBatch(db, {
    connector: "gmail",
    stream: "inbox",
    documents,
    nextCursor: "c",
  })
}

/**
 * A thread of `count` messages, each replying to the previous one and quoting it, with one to three
 * filler paragraphs of new text. Dates rise by one hour per message.
 */
export function generateThread(
  count: number,
  threadId = "t-200"
): IndexedDocument[] {
  const docs: IndexedDocument[] = []
  const ids: string[] = []
  for (let i = 0; i < count; i++) {
    const id = `${threadId}-m${i}`
    const messageId = `<${id}@example.invalid>`
    const author = PEOPLE[i % PEOPLE.length] ?? "Ada Quill"
    const reader = PEOPLE[(i + 1) % PEOPLE.length] ?? "Bram Oster"
    const fresh = Array.from(
      { length: 1 + (i % 3) },
      (_, k) => `Point ${i}.${k}: ${FILLER}`
    ).join("\n\n")
    const previous = i === 0 ? "" : `Point ${i - 1}.0: ${FILLER}`
    const quoted =
      i === 0
        ? ""
        : `\n\nOn 2030-01-01, ${PEOPLE[(i - 1) % PEOPLE.length] ?? ""} wrote:\n> ${previous}\n> ${FILLER}`
    const date = new Date(Date.UTC(2030, 0, 1, i)).toISOString()
    docs.push(
      mail({
        id,
        date,
        subject: "Re: Quarterly plan",
        body: `${fresh}${quoted}`,
        from: author,
        to: [reader],
        messageId,
        ...(i === 0 ? {} : { inReplyTo: ids[i - 1] }),
        references: ids.slice(-10),
        threadId,
      })
    )
    ids.push(messageId)
  }
  return docs
}

export interface TodoSpec {
  id: string
  title: string
  status?: "open" | "completed" | "canceled"
  due?: string
  /** The Things modification date, which orders to-dos of equal match. */
  at?: string
}

/** Index synthetic Things to-dos the way the sync does: a document, its head and its facts. */
export function indexTodos(db: DatabaseSync, specs: TodoSpec[]): void {
  const documents = specs.map((spec) => ({
    sha256: sha(`todo:${spec.id}:${spec.status ?? "open"}`),
    source: "things",
    sourceRef: `things:///show?id=${encodeURIComponent(spec.id)}`,
    mime: "application/x-eido-things-todo",
    title: spec.title,
    body: spec.title,
    occurredAt: spec.at ?? "2030-01-01T00:00:00.000Z",
  }))
  ingestBatch(db, {
    connector: "things",
    stream: "todos",
    documents,
    heads: documents.map((d) => ({
      source: d.source,
      sourceRef: d.sourceRef,
      sha256: d.sha256,
    })),
    nextCursor: "c",
  })
  const insert = db.prepare(
    "INSERT INTO things_todo_facts (sha256, todo_id, status, due_date) VALUES (?, ?, ?, ?)"
  )
  for (const [i, spec] of specs.entries())
    insert.run(
      documents[i]?.sha256 ?? "",
      spec.id,
      spec.status ?? "open",
      spec.due ?? null
    )
}

export interface EventSpec {
  uid: string
  title: string
  start: string
  end?: string
  allDay?: boolean
  /** The calendar source. Default: Apple Calendar. */
  source?: string
  /** Default: cal-1. */
  calendar?: string
  /** Apple event flags as a sync stores them; omitted, they are NULL (unknown), as before v17. */
  hasAttendees?: boolean
  recurring?: boolean
  /** Stored as a sync stores them; with neither, they are unknown, as before v16. */
  location?: string
  notes?: string
  /** False: they stand in its text alone, as before v16. */
  detailsKnown?: false
  /** Set to index the event as a past version with no current head. */
  retired?: boolean
}

/** Index synthetic calendar events with their facts, as a calendar sync does. */
export function indexEvents(
  db: DatabaseSync,
  specs: EventSpec[],
  /** The entity each event document belongs to, for a data DB, where a document needs one. */
  entityId?: string
): void {
  for (const spec of specs) {
    const source = spec.source ?? "apple-eventkit"
    const known =
      spec.detailsKnown !== false &&
      (spec.location !== undefined || spec.notes !== undefined)
    const calendar = spec.calendar ?? "cal-1"
    const digest = sha(
      `event:${source}:${spec.uid}:${spec.title}${calendar === "cal-1" ? "" : `:${calendar}`}`
    )
    const sourceRef = `${source}://calendar/${calendar}/event/${encodeURIComponent(spec.uid)}`
    ingestBatch(db, {
      connector: source,
      stream: `calendar:${calendar}`,
      documents: [
        {
          sha256: digest,
          source,
          sourceRef,
          mime: "application/x-eido-calendar-event",
          title: spec.title,
          body: [spec.title, spec.location, spec.notes]
            .filter((part) => part !== undefined)
            .join("\n\n"),
          occurredAt: spec.start,
          ...(entityId === undefined ? {} : { entityId }),
        },
      ],
      heads: [{ source, sourceRef, sha256: spec.retired ? null : digest }],
      nextCursor: "c",
    })
    db.prepare(
      `INSERT INTO calendar_event_facts
         (sha256, source, calendar_id, event_id, start_at, end_at, all_day,
          has_attendees, recurring, details_known, location, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      digest,
      source,
      calendar,
      spec.uid,
      spec.start,
      spec.end ?? spec.start,
      spec.allDay ? 1 : 0,
      spec.hasAttendees === undefined ? null : spec.hasAttendees ? 1 : 0,
      spec.recurring === undefined ? null : spec.recurring ? 1 : 0,
      known ? 1 : 0,
      known ? (spec.location ?? null) : null,
      known ? (spec.notes ?? null) : null
    )
  }
}
