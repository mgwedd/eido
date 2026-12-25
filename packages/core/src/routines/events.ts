import type { DatabaseSync } from "node:sqlite"
import {
  addDays,
  fromPeople,
  localInstant,
  localParts,
  routineSlot,
} from "@eido/schemas"
import type { GateRoutine, GateRoutinePeople } from "@eido/schemas"
import { authorReader, bareId, vouchedReader } from "../access/senders"
import { MAIL_SOURCES } from "../connectors/mail/sent"
import { sha256Hex } from "../digest/fingerprint"
import { billAmounts } from "../ledger/looks-paid"
import { hasRun, readWatch } from "./store"
import type { Watch } from "./store"

// What starts a routine that waits for mail or for a bill (ADR 0026). A mail counts only for who sent
// it, which the host that received it has to vouch for, and what it answers. What it says is never
// read here, so no text can start a routine, and mail that is older than the routine, or than eido's
// first look at that mailbox, starts none. A bill has an amount, and one that came by mail is held
// to the same sender.

type Row = Record<string, unknown>
type BillWhen = Extract<GateRoutine["when"], { type: "bill" }>

/**
 * How long a mail is looked at again. The mail it answers may be read from the sent folder only
 * later, and a Mac that slept in between needs a day to catch up.
 */
const LOOK_AGAIN_MS = 86_400_000

const string = (row: Row, key: string): string | undefined =>
  typeof row[key] === "string" ? row[key] : undefined

const NEW_MAIL = `SELECT d.rowid AS place, d.sha256, t.message_id, t.occurred_at, t.in_reply_to, t.references_json
  FROM documents d JOIN document_text t ON t.sha256 = d.sha256
  WHERE d.rowid > ? AND d.ingested_at >= ? AND d.source IN ('gmail', 'proton')
    AND d.mime = 'message/rfc822' AND t.attachment_of IS NULL
  ORDER BY d.rowid`

/** Whether a mail from these people counts for a routine. */
export interface MailReader {
  /** The mails stored after a document, since a time and dated after it, oldest first. */
  since: (scanned: number, since: Date) => Mail[]
  from: (mail: Mail, people: GateRoutinePeople) => boolean
  /** The same message in every mailbox it was read from, itself among them. */
  copies: (mail: Mail) => string[]
  /** Whether it answers a mail in the owner's sent folder. An away note answers nothing. */
  answersOwner: (mail: Mail) => boolean
}

export interface Mail {
  sha256: string
  /** Where it stands in the order in which documents were stored. */
  place: number
  /** Its Message-ID, without the angle brackets. */
  id?: string
  /** It was there before eido first read its mailbox. */
  old: boolean
  /** Who wrote it, as an address the receiving host vouched for. */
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
  const named = db.prepare(
    "SELECT sha256 FROM document_text WHERE message_id IN (?, ?)"
  )
  const ownersMail = db.prepare(
    `SELECT 1 FROM document_text t JOIN mail_sent s ON s.sha256 = t.sha256
     WHERE t.message_id IN (SELECT value FROM json_each(?)) LIMIT 1`
  )
  return {
    since: (scanned, since) => {
      const mails = stored.all(scanned, since.toISOString()).flatMap((row) => {
        const sha256 = String(row["sha256"])
        const dated = Date.parse(string(row, "occurred_at") ?? "")
        // Written the other way round, so that a mail with no date counts as old.
        if (!(dated > since.getTime())) return []
        const author = authorOf(sha256)
        if (author === undefined) return []
        const references: unknown = JSON.parse(
          string(row, "references_json") ?? "[]"
        )
        const id = bareId(string(row, "message_id") ?? "")
        return {
          sha256,
          place: Number(row["place"]),
          ...(id === "" ? {} : { id }),
          dated,
          old: dated < firstRead(sha256),
          author,
          answered: [
            string(row, "in_reply_to"),
            ...(Array.isArray(references) ? (references as unknown[]) : []),
          ].filter((id): id is string => typeof id === "string"),
        }
      })
      return mails.sort((a, b) => a.dated - b.dated || a.place - b.place)
    },
    // The author has to be the same too: anyone can put the Message-ID of another mail on theirs.
    copies: ({ sha256, id, author }) => [
      sha256,
      ...(id === undefined ? [] : named.all(id, `<${id}>`))
        .map((row) => String(row["sha256"]))
        .filter((copy) => copy !== sha256 && authorOf(copy) === author),
    ],
    from: (mail, people) => fromPeople(people, { addresses: [mail.author] }),
    answersOwner: ({ sha256, answered }) => {
      if (automatic.get(sha256) !== undefined) return false
      const ids = answered.flatMap((id) => [bareId(id), `<${bareId(id)}>`])
      return ownersMail.get(JSON.stringify(ids)) !== undefined
    },
  }
}

export interface MailEvents {
  /**
   * The mails that start the routine and have no run yet, oldest first, each message once however
   * many mailboxes it came to. One that gets no run now is here again on every later look, for as
   * many days as it takes. A row in `routine_runs`, of any state, is what takes it out for good.
   */
  slots: string[]
  /** Where the next look begins: never past a mail in `slots`, whether or not it gets its run now. */
  watch: Watch
}

/**
 * The mails that start a routine and have not yet, and where the next look begins. Mail starts it
 * from `since` on, and ends it from `endsSince` on, which is another time when the owner changed
 * only one of the two.
 */
export function mailEvents(
  db: DatabaseSync,
  reader: MailReader,
  {
    routine,
    since,
    endsSince = since,
  }: { routine: GateRoutine; since: Date; endsSince?: Date },
  now: Date
): MailEvents {
  const before = readWatch(db, routine.id, since.toISOString())
  const { when, ends } = routine
  const arrived = (from: Date): Mail[] =>
    reader.since(before.scanned, from).filter((mail) => !mail.old)
  const known =
    before.endedAt !== undefined &&
    Date.parse(before.endedAt) >= endsSince.getTime()
      ? before.endedAt
      : undefined
  const endedAt =
    known ??
    (ends?.type === "mail" &&
    arrived(endsSince).some((mail) => reader.from(mail, ends.people))
      ? now.toISOString()
      : undefined)
  const taken = new Set<string>()
  const waiting =
    when.type !== "mail"
      ? []
      : arrived(since).filter((mail) => {
          if (
            (when.people !== undefined && !reader.from(mail, when.people)) ||
            (when.answers && !reader.answersOwner(mail))
          )
            return false
          const copies = reader.copies(mail)
          const again = copies.some(
            (copy) =>
              taken.has(copy) || hasRun(db, routine.id, routineSlot.mail(copy))
          )
          taken.add(mail.sha256)
          return !again
        })
  const settled = db
    .prepare(
      "SELECT max(rowid) AS last FROM documents WHERE rowid > ? AND ingested_at < ?"
    )
    .get(before.scanned, new Date(now.getTime() - LOOK_AGAIN_MS).toISOString())
  return {
    slots: waiting.map(({ sha256 }) => routineSlot.mail(sha256)),
    watch: {
      scanned: Math.min(
        Number(settled?.["last"] ?? before.scanned),
        ...waiting.map(({ place }) => place - 1)
      ),
      ...(endedAt === undefined ? {} : { endedAt }),
    },
  }
}

// A dated to-do of Things is an obligation too, but no bill, and one that a routine added itself
// would start that routine again. Nor does anything count from a document with a part that reads
// like instructions to a model.
const OPEN_BILLS = `SELECT o.id, o.due_at, o.updated_at, d.sha256, d.source, t.attachment_of
  FROM obligations o JOIN documents d ON d.sha256 = o.doc_id
  LEFT JOIN document_text t ON t.sha256 = o.doc_id
  WHERE o.status = 'open' AND o.direction IS NULL AND o.due_at >= ? AND d.source <> 'things'
    AND NOT EXISTS (
      SELECT 1 FROM obligations s WHERE s.doc_id = o.doc_id AND s.injection_suspected = 1)
  ORDER BY o.due_at, o.id`

/**
 * Whether a document may bring a bill. The owner put their files where eido reads them, but anyone
 * can send mail, so a mail, and what is attached to one, needs a sender who is vouched for.
 */
function billSource(db: DatabaseSync): (document: Row) => boolean {
  const vouched = vouchedReader(db)
  const mails = db.prepare(
    "SELECT sha256 FROM documents WHERE source = ? AND source_ref = ?"
  )
  return (document) => {
    const source = String(document["source"])
    if (!MAIL_SOURCES.some((mail) => mail === source)) return true
    const parent = string(document, "attachment_of")
    const from = parent === undefined ? [document] : mails.all(source, parent)
    return (
      from.length > 0 &&
      from.every((mail) => vouched(String(mail["sha256"])) !== undefined)
    )
  }
}

/** Every open bill that is not overdue, earliest due first, with when a routine runs for it. */
function openBills(
  db: DatabaseSync,
  when: BillWhen,
  timezone: string,
  now: Date
): { slot: string; at: Date; learnt: Date }[] {
  const dated = db.prepare(OPEN_BILLS).all(localParts(now, timezone).date)
  const amounts = billAmounts(
    db,
    dated.map((row) => Number(row["id"]))
  )
  const mayBring = billSource(db)
  return dated
    .filter((row) => amounts.has(Number(row["id"])) && mayBring(row))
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
 * The bills whose time has come and that have no run yet, earliest due first. One that eido learnt
 * of, or whose date changed, after its time comes at once, until the day it is due. One that gets no
 * run now is here again on every later look until that day.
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
