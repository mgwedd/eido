import type { DatabaseSync } from "node:sqlite"
import {
  addDays,
  fromPeople,
  localInstant,
  localParts,
  routineSlot,
} from "@eido/schemas"
import type { GateRoutine, GateRoutinePeople } from "@eido/schemas"
import { authorReader } from "../access/senders"
import { sha256Hex } from "../digest/fingerprint"
import { hasRun, readWatch } from "./store"
import type { Watch } from "./store"

// What starts a routine that waits for mail or for a bill (ADR 0026). A mail counts only for who sent
// it and what it answers, as facts eido can vouch for. What it says is never read here, so no text
// can start a routine, and mail that is older than the routine, or than eido's first look at that
// mailbox, starts none.

type Row = Record<string, unknown>
type BillWhen = Extract<GateRoutine["when"], { type: "bill" }>

/**
 * How long a mail is looked at again. The mail it answers may be read from the sent folder only
 * later, and a Mac that slept in between needs a day to catch up.
 */
const LOOK_AGAIN_MS = 86_400_000

const string = (row: Row, key: string): string | undefined =>
  typeof row[key] === "string" ? row[key] : undefined

const NEW_MAIL = `SELECT d.sha256, d.ingested_at, t.occurred_at, t.in_reply_to, t.references_json
  FROM documents d JOIN document_text t ON t.sha256 = d.sha256
  WHERE d.rowid > ? AND d.ingested_at >= ? AND d.source IN ('gmail', 'proton')
    AND d.mime = 'message/rfc822' AND t.attachment_of IS NULL
  ORDER BY d.rowid`

/** Whether a mail from these people counts for a routine. */
export interface MailReader {
  /** The mails stored after a document, since a time and dated after it, oldest first. */
  since: (scanned: number, since: Date) => Mail[]
  from: (mail: Mail, people: GateRoutinePeople) => boolean
  /** Whether it answers a mail in the owner's sent folder. An away note answers nothing. */
  answersOwner: (mail: Mail) => boolean
}

export interface Mail {
  sha256: string
  /** It was there before eido first read its mailbox. */
  old: boolean
  /** Who wrote it, as an address eido can vouch for. */
  author: string
  answered: readonly string[]
}

export function createMailReader(
  db: DatabaseSync,
  own: () => ReadonlySet<string>
): MailReader {
  const stored = db.prepare(NEW_MAIL)
  const authorOf = authorReader(db, own)
  const mailboxes = db.prepare(
    "SELECT mailbox_id FROM mail_message_mailboxes WHERE sha256 = ?"
  )
  // The rowid keeps the order in which documents were stored.
  const oldest = db.prepare(
    `SELECT d.ingested_at FROM documents d WHERE EXISTS (
       SELECT 1 FROM mail_message_mailboxes m WHERE m.sha256 = d.sha256 AND m.mailbox_id = ?)
     ORDER BY d.rowid LIMIT 1`
  )
  const firstReads = new Map<string, number>()
  /** When eido first read the mailbox a mail is in: what is dated before is old mail. */
  function firstRead(sha256: string): number {
    const times = mailboxes.all(sha256).map((row) => {
      const mailbox = String(row["mailbox_id"])
      const known = firstReads.get(mailbox)
      if (known !== undefined) return known
      const at = Date.parse(String(oldest.get(mailbox)?.["ingested_at"]))
      firstReads.set(mailbox, at)
      return at
    })
    return times.length === 0 ? 0 : Math.min(...times)
  }
  const automatic = db.prepare(
    `SELECT 1 FROM mail_message_facts
     WHERE sha256 = ? AND lower(trim(coalesce(auto_submitted, 'no'))) <> 'no'`
  )
  const ownersMail = db.prepare(
    `SELECT 1 FROM document_text t JOIN mail_sent s ON s.sha256 = t.sha256
     WHERE t.message_id IN (SELECT value FROM json_each(?)) LIMIT 1`
  )
  return {
    since: (scanned, since) =>
      stored.all(scanned, since.toISOString()).flatMap((row) => {
        const sha256 = String(row["sha256"])
        const dated = Date.parse(string(row, "occurred_at") ?? "")
        // Written the other way round, so that a mail with no date counts as old.
        if (!(dated > since.getTime())) return []
        const author = authorOf(sha256)
        if (author === undefined) return []
        const references: unknown = JSON.parse(
          string(row, "references_json") ?? "[]"
        )
        return {
          sha256,
          old: dated < firstRead(sha256),
          author,
          answered: [
            string(row, "in_reply_to"),
            ...(Array.isArray(references) ? (references as unknown[]) : []),
          ].filter((id): id is string => typeof id === "string"),
        }
      }),
    from: (mail, people) => fromPeople(people, { addresses: [mail.author] }),
    answersOwner: ({ sha256, answered }) => {
      if (automatic.get(sha256) !== undefined) return false
      // Not everyone keeps the angle brackets of a Message-ID.
      const ids = answered.flatMap((id) => {
        const bare = id.trim().replace(/^<(.*)>$/u, "$1")
        return [bare, `<${bare}>`]
      })
      return ownersMail.get(JSON.stringify(ids)) !== undefined
    },
  }
}

/** The mails that start a routine and have not yet, and where the next look begins. */
export function mailEvents(
  db: DatabaseSync,
  reader: MailReader,
  {
    routine,
    since,
    endsSince,
  }: { routine: GateRoutine; since: Date; endsSince: Date },
  now: Date
): { slots: string[]; watch: Watch } {
  const before = readWatch(db, routine.id, since.toISOString())
  const { when, ends } = routine
  const mails = reader.since(before.scanned, since).filter((mail) => !mail.old)
  const last = ends?.type === "mail" ? ends.people : undefined
  const ended =
    last !== undefined &&
    reader
      .since(before.scanned, endsSince)
      .some((mail) => !mail.old && reader.from(mail, last))
  const slots =
    when.type !== "mail"
      ? []
      : mails
          .filter(
            (mail) =>
              (when.people === undefined || reader.from(mail, when.people)) &&
              (!when.answers || reader.answersOwner(mail))
          )
          .map((mail) => routineSlot.mail(mail.sha256))
          .filter((slot) => !hasRun(db, routine.id, slot))
  const settled = db
    .prepare(
      "SELECT max(rowid) AS last FROM documents WHERE rowid > ? AND ingested_at < ?"
    )
    .get(before.scanned, new Date(now.getTime() - LOOK_AGAIN_MS).toISOString())
  return {
    slots,
    watch: {
      scanned: Number(settled?.["last"] ?? before.scanned),
      ...(before.endedAt !== undefined
        ? { endedAt: before.endedAt }
        : ended
          ? { endedAt: now.toISOString() }
          : {}),
    },
  }
}

// A dated to-do of Things is an obligation too, but no bill, and one that a routine added itself
// would start that routine again.
const OPEN_BILLS = `SELECT o.id, o.due_at, o.updated_at FROM obligations o
  JOIN documents d ON d.sha256 = o.doc_id
  WHERE o.status = 'open' AND o.direction IS NULL AND o.due_at >= ? AND d.source <> 'things'
  ORDER BY o.due_at, o.id`

/** Every open bill that is not overdue, with when a routine runs for it. */
function openBills(
  db: DatabaseSync,
  when: BillWhen,
  timezone: string,
  now: Date
): { slot: string; at: Date; learnt: Date }[] {
  return db
    .prepare(OPEN_BILLS)
    .all(localParts(now, timezone).date)
    .map((row) => {
      const due = String(row["due_at"])
      return {
        slot: routineSlot.bill(Number(row["id"]), due),
        at: localInstant(addDays(due, -when.daysBefore), when.time, timezone),
        learnt: new Date(string(row, "updated_at") ?? 0),
      }
    })
}

/**
 * The bills whose time has come. One that eido learnt of, or whose date changed, after its time
 * comes at once, until the day it is due.
 */
export function billEvents(
  db: DatabaseSync,
  { routine, since }: { routine: GateRoutine; since: Date },
  timezone: string,
  now: Date
): string[] {
  const { when } = routine
  if (when.type !== "bill") return []
  return openBills(db, when, timezone, now)
    .filter(
      ({ slot, at, learnt }) =>
        at.getTime() <= now.getTime() &&
        Math.max(at.getTime(), learnt.getTime()) >= since.getTime() &&
        !hasRun(db, routine.id, slot)
    )
    .map(({ slot }) => slot)
}

/** The slot of the open bill that is due first. */
export const soonestBill = (
  db: DatabaseSync,
  when: BillWhen,
  timezone: string,
  now: Date
): string | undefined => openBills(db, when, timezone, now)[0]?.slot

/** When the next bill that eido knows of starts a routine. */
export function nextBill(
  db: DatabaseSync,
  when: BillWhen,
  timezone: string,
  now: Date
): Date | undefined {
  const times = openBills(db, when, timezone, now)
    .map(({ at }) => at.getTime())
    .filter((at) => at > now.getTime())
  return times.length === 0 ? undefined : new Date(Math.min(...times))
}

/** What a run is about: its document, and one name for everything about the same thing. */
export interface RunSubject {
  document: string
  subject: string
}

export function subjectOfMail(db: DatabaseSync, sha256: string): RunSubject {
  const row = db
    .prepare(
      `SELECT d.source, t.thread_id FROM documents d JOIN document_text t ON t.sha256 = d.sha256
       WHERE d.sha256 = ?`
    )
    .get(sha256)
  const thread = row === undefined ? undefined : string(row, "thread_id")
  // Hashed: a thread is named by an id its sender may have made up, of any length.
  return {
    document: sha256,
    subject: `thread:${sha256Hex(JSON.stringify([row?.["source"], thread ?? sha256]))}`,
  }
}

export function subjectOfBill(
  db: DatabaseSync,
  obligation: string
): RunSubject | undefined {
  const row = db
    .prepare("SELECT doc_id FROM obligations WHERE id = ?")
    .get(Number(obligation))
  return row === undefined
    ? undefined
    : { document: String(row["doc_id"]), subject: `bill:${obligation}` }
}
