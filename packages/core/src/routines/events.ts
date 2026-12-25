import type { DatabaseSync } from "node:sqlite"
import {
  EVENT_RUNS_A_DAY,
  addDays,
  endedBy,
  fromPeople,
  localInstant,
  localParts,
  mailEntryProblem,
  parseSlot,
  routineSlot,
} from "@eido/schemas"
import type { GateRoutine, GateRoutinePeople } from "@eido/schemas"
import { authorReader, bareId, vouchedReader } from "../access/senders"
import { asciiAddress, domainOf } from "../connectors/mail/address"
import { MAIL_SOURCES } from "../connectors/mail/sent"
import { sha256Hex } from "../digest/fingerprint"
import { billAmounts } from "../ledger/looks-paid"
import { parseAddress } from "../propose/draft-recipients"
import { hasRun, inGap, readWatch } from "./store"
import type { Watch } from "./store"

// What starts a routine that waits for mail or for a bill (ADR 0026). A mail counts only for who sent
// it, which the host that received it has to vouch for, and what it answers. What it says is never
// read here, so no text can start a routine, and mail that is older than the routine, or than eido's
// first look at that mailbox, starts none. A bill has an amount, and one that came by mail is held
// to the same sender.

type Row = Record<string, unknown>

/**
 * How long a mail is looked at again. The mail it answers may be read from the sent folder only
 * later, and a Mac that slept in between needs a day to catch up.
 */
const LOOK_AGAIN_MS = 86_400_000

/**
 * How often a day the mail of one company, or of one person at a mail provider, may start one
 * routine. All strangers together have as much.
 */
const COMPANY_RUNS_A_DAY = 5

/** How long eido has to have had mail from a stranger before their bills go ahead of the others'. */
const HEARD_FOR_MS = 14 * 86_400_000

/** A mail or a bill that starts a routine and has no run yet. */
export interface RoutineEvent {
  slot: string
  /** When it came: a mail, or the time to run for a bill. */
  at: Date
  /** Whose mail brought it, as an address. The owner's own files have no sender. */
  sender?: string
  /** It is from somebody the owner never wrote to. */
  stranger?: boolean
}

/**
 * Who a sender counts as: a company, by its domain with every name under it, or the address without
 * its tag where the domain is nobody's own. A domain in another script is taken for somebody's own.
 */
function companyOf(address: string): string {
  const labels = domainOf(address).split(".")
  const own = labels
    .map((_label, from) => labels.slice(from).join("."))
    .filter(
      (domain) =>
        domain.includes(".") &&
        (domain.includes("xn--") || mailEntryProblem(domain) === undefined)
    )
  return own.at(-1) ?? address.replace(/\+.*@/, "@")
}

/** Who brought a mail or a bill. */
type Bringer = Pick<RoutineEvent, "sender" | "stranger">

/** Counts how often each name came up, and answers with how often it had before. */
function counter(): (name: string) => number {
  const had = new Map<string, number>()
  return (name) => {
    const before = had.get(name) ?? 0
    had.set(name, before + 1)
    return before
  }
}

/**
 * Which of the events that wait, in the order they came, get their run now, at most `room` of them.
 * `today` is who brought those that ran in the last day. The owner's own files go first, and
 * strangers last. Companies take turns, whoever had the fewest runs first, and so do the senders of
 * one company, so one who writes a lot holds no other up, from however many addresses. Strangers
 * share what one company has, since anyone can be any number of them.
 */
export function takeTurns(
  waiting: readonly RoutineEvent[],
  today: readonly Bringer[],
  room = Infinity
): RoutineEvent[] {
  const ofSender = counter()
  const ofCompany = counter()
  let strangers = today.filter(({ stranger }) => stranger).length
  for (const { sender } of today)
    if (sender !== undefined) {
      ofSender(sender)
      ofCompany(companyOf(sender))
    }
  const taken = new Set(
    waiting
      .map((event) => ({
        event,
        turn: event.sender === undefined ? 0 : ofSender(event.sender),
      }))
      .sort((a, b) => a.turn - b.turn)
      .flatMap(({ event }) => {
        const { sender, stranger = false } = event
        const turn = sender === undefined ? -1 : ofCompany(companyOf(sender))
        return turn < COMPANY_RUNS_A_DAY
          ? { event, turn, last: Number(stranger) }
          : []
      })
      .sort((a, b) => a.last - b.last || a.turn - b.turn)
      .filter(
        ({ event }) =>
          event.stranger !== true || strangers++ < COMPANY_RUNS_A_DAY
      )
      .slice(0, Math.max(0, Math.min(room, EVENT_RUNS_A_DAY - today.length)))
      .map(({ event }) => event)
  )
  return waiting.filter((event) => taken.has(event))
}

const string = (row: Row, key: string): string | undefined =>
  typeof row[key] === "string" ? row[key] : undefined

const NEW_MAIL = `SELECT d.rowid AS place, d.sha256, d.ingested_at, t.message_id, t.occurred_at, t.in_reply_to, t.references_json
  FROM documents d JOIN document_text t ON t.sha256 = d.sha256
  WHERE d.rowid > ? AND d.ingested_at >= ? AND d.source IN ('gmail', 'proton')
    AND d.mime = 'message/rfc822' AND t.attachment_of IS NULL
  ORDER BY d.rowid`

/** Whether a mail from these people counts for a routine. */
export interface MailReader {
  /** The mails stored after a document, since a time and dated after it, in the order they came. */
  since: (scanned: number, since: Date) => Mail[]
  from: (mail: Mail, people: GateRoutinePeople) => boolean
  /** The same message in every mailbox it was read from, itself among them. */
  copies: (mail: Mail) => string[]
  /**
   * Whether it answers a mail in the owner's sent folder, as someone that mail went to or a colleague
   * of theirs. An away note answers nothing.
   */
  answersOwner: (mail: Mail) => boolean
}

export interface Mail {
  sha256: string
  /** Where it stands in the order in which documents were stored. */
  place: number
  /** When it was sent, as far as it says, and no later than eido stored it. */
  at: Date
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
  const wroteTo = db.prepare(
    `SELECT a.address FROM document_text t JOIN mail_sent s ON s.sha256 = t.sha256
     JOIN mail_addresses a ON a.sha256 = t.sha256 AND a.role IN ('to', 'cc', 'bcc')
     WHERE t.message_id IN (SELECT value FROM json_each(?))`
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
        const id = bareId(string(row, "message_id") ?? "")
        return {
          sha256,
          place: Number(row["place"]),
          at: new Date(Math.min(dated, Date.parse(String(row["ingested_at"])))),
          ...(id === "" ? {} : { id }),
          old: dated < firstRead(sha256),
          author,
          answered: [
            string(row, "in_reply_to"),
            ...(Array.isArray(references) ? (references as unknown[]) : []),
          ].filter((id): id is string => typeof id === "string"),
        }
      }),
    // The author has to be the same too: anyone can put the Message-ID of another mail on theirs.
    copies: ({ sha256, id, author }) => [
      sha256,
      ...(id === undefined ? [] : named.all(id, `<${id}>`))
        .map((row) => String(row["sha256"]))
        .filter((copy) => copy !== sha256 && authorOf(copy) === author),
    ],
    from: (mail, people) => fromPeople(people, { addresses: [mail.author] }),
    answersOwner: ({ sha256, author, answered }) => {
      if (automatic.get(sha256) !== undefined) return false
      const ids = answered.flatMap((id) => [bareId(id), `<${bareId(id)}>`])
      const domain = domainOf(author)
      return wroteTo.all(JSON.stringify(ids)).some((row) => {
        const written = parseAddress(String(row["address"]))
        const address = written === null ? undefined : asciiAddress(written)
        return (
          address !== undefined &&
          !own().has(address) &&
          (address === author ||
            // A domain that a routine could listen to: anyone can have an address at another.
            (domainOf(address) === domain &&
              mailEntryProblem(domain) === undefined))
        )
      })
    },
  }
}

interface MailEvents {
  /**
   * The mails that start the routine and have no run yet, in the order they came, each message once
   * however many mailboxes it came to. One that gets no run now is here again on every later look,
   * for as many days as it takes. A row in `routine_runs`, of any state, is what takes it out for good.
   */
  events: RoutineEvent[]
  /** Where the next look begins: never past a mail in `events`, whether or not it gets its run now. */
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
    endsSince,
  }: { routine: GateRoutine; since: Date; endsSince: Date },
  now: Date
): MailEvents {
  const { endedAt: ended, ...before } = readWatch(
    db,
    routine.id,
    since.toISOString()
  )
  const { when, ends } = routine
  const arrived = (from: Date): Mail[] =>
    reader.since(before.scanned, from).filter((mail) => !mail.old)
  const endedAt =
    ended ??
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
            inGap(before, mail.at) ||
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
    events: waiting.map(({ sha256, at, author }) => ({
      slot: routineSlot.mail(sha256),
      at,
      sender: author,
    })),
    watch: {
      ...before,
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
 * Who a document that may bring a bill is from. The owner put their files where eido reads them,
 * and those have no sender. Anyone can send mail, so a mail, and what is attached to one, needs one
 * who is vouched for: without, it brings no bill, and the answer is undefined.
 */
function billSource(
  db: DatabaseSync
): (document: Row) => Pick<RoutineEvent, "sender"> | undefined {
  const vouched = vouchedReader(db)
  const mails = db.prepare(
    "SELECT sha256 FROM documents WHERE source = ? AND source_ref = ?"
  )
  return (document) => {
    const source = String(document["source"])
    if (!MAIL_SOURCES.some((mail) => mail === source)) return {}
    const parent = string(document, "attachment_of")
    const from = parent === undefined ? [document] : mails.all(source, parent)
    const senders = from.map((mail) => vouched(String(mail["sha256"])))
    const [sender] = senders
    return sender === undefined || senders.includes(undefined)
      ? undefined
      : { sender }
  }
}

/** An open bill, and when the routine runs for it. */
interface Bill extends RoutineEvent {
  due: string
  learnt: Date
}

/**
 * Every open bill that can start a routine and is due then or later, earliest due first. One from a
 * stranger uses up none of a number of runs.
 */
function billsFrom(
  db: DatabaseSync,
  { when, ends }: Pick<GateRoutine, "when" | "ends">,
  timezone: string,
  date: string
): Bill[] {
  if (when.type !== "bill") return []
  const dated = db.prepare(OPEN_BILLS).all(date)
  const amounts = billAmounts(
    db,
    dated.map((row) => Number(row["id"]))
  )
  const sourceOf = billSource(db)
  const isStranger = strangerReader(db)
  return dated
    .filter((row) => amounts.has(Number(row["id"])))
    .flatMap((row) => {
      const source = sourceOf(row)
      if (
        source === undefined ||
        (ends?.type === "runs" && isStranger(source.sender))
      )
        return []
      const due = String(row["due_at"])
      return {
        ...source,
        due,
        slot: routineSlot.bill(Number(row["id"]), due),
        at: localInstant(addDays(due, -when.daysBefore), when.time, timezone),
        learnt: new Date(string(row, "updated_at") ?? 0),
      }
    })
}

/** The bills of `billsFrom` that are not overdue. */
const openBills = (
  db: DatabaseSync,
  routine: Pick<GateRoutine, "when" | "ends">,
  timezone: string,
  now: Date
): Bill[] => billsFrom(db, routine, timezone, localParts(now, timezone).date)

/** The companies, and the people at mail providers, whose vouched mail eido stored by then. */
function heardFrom(db: DatabaseSync, by: Date): Set<string> {
  const authors = db
    .prepare(
      `SELECT DISTINCT a.address FROM mail_addresses a
       JOIN mail_checks c ON c.sha256 = a.sha256 AND c.vouched = 1
       JOIN documents d ON d.sha256 = a.sha256
       WHERE a.role = 'from' AND d.ingested_at <= ?`
    )
    .all(by.toISOString())
  return new Set(
    authors.flatMap((row) => {
      const address = asciiAddress(String(row["address"]).trim())
      return address === undefined ? [] : companyOf(address.toLowerCase())
    })
  )
}

/** Reads whether a sender is of a company, or is a person, that the owner never wrote to. */
function strangerReader(
  db: DatabaseSync
): (sender: string | undefined) => boolean {
  const readKnown = (): Set<string> =>
    new Set(
      db
        .prepare(
          `SELECT DISTINCT a.address FROM mail_addresses a JOIN mail_sent s ON s.sha256 = a.sha256
           WHERE a.role IN ('to', 'cc', 'bcc')`
        )
        .all()
        .flatMap((row) => {
          const written = parseAddress(String(row["address"]))
          const address = written === null ? undefined : asciiAddress(written)
          return address === undefined ? [] : companyOf(address)
        })
    )
  let known: Set<string> | undefined
  return (sender) =>
    sender !== undefined && !(known ??= readKnown()).has(companyOf(sender))
}

/** A bill that eido learnt of after its time comes when eido learnt of it. */
const cameAt = ({ slot, sender, at, learnt }: Bill): RoutineEvent => ({
  slot,
  ...(sender === undefined ? {} : { sender }),
  at: learnt > at ? learnt : at,
})

/**
 * The bills that came for a routine and are past due now without a run, because more came than it
 * may run for or the Mac was asleep.
 */
export function missedBills(
  db: DatabaseSync,
  { routine, since }: { routine: GateRoutine; since: Date },
  timezone: string,
  now: Date
): RoutineEvent[] {
  const { id } = routine
  const watch = readWatch(db, id, since.toISOString())
  const { date } = localParts(now, timezone)
  return billsFrom(db, routine, timezone, localParts(since, timezone).date)
    .filter(
      ({ slot, due, learnt }) =>
        due < date &&
        localParts(learnt, timezone).date <= due &&
        !hasRun(db, id, slot)
    )
    .map(cameAt)
    .filter(({ at }) => at >= since && !inGap(watch, at))
}

/**
 * The bills whose time has come and that have no run yet. Those of strangers whose mail is new to
 * eido come after all others, and the one that is due first is in front. One that eido learnt of, or
 * whose date changed, after its time comes at once, until the day it is due. One that gets no run
 * now is here again on every later look until that day.
 */
export function billEvents(
  db: DatabaseSync,
  { routine, since }: { routine: GateRoutine; since: Date },
  timezone: string,
  now: Date
): RoutineEvent[] {
  const { id } = routine
  const watch = readWatch(db, id, since.toISOString())
  const isStranger = strangerReader(db)
  const bills = openBills(db, routine, timezone, now)
    .filter(({ slot, at }) => at <= now && !hasRun(db, id, slot))
    .map(cameAt)
    .filter(({ at }) => at >= since && !inGap(watch, at))
    .map((bill) =>
      isStranger(bill.sender) ? { ...bill, stranger: true } : bill
    )
  if (!bills.some(({ stranger }) => stranger)) return bills
  const heard = heardFrom(db, new Date(now.getTime() - HEARD_FOR_MS))
  const isNew = ({ sender, stranger }: RoutineEvent): boolean =>
    stranger === true && sender !== undefined && !heard.has(companyOf(sender))
  return bills.sort((a, b) => Number(isNew(a)) - Number(isNew(b)))
}

/** Reads who brought the mails and the bills of runs. */
export function bringerReader(
  db: DatabaseSync,
  own: () => ReadonlySet<string>
): (slots: readonly string[]) => Bringer[] {
  const authorOf = authorReader(db, own)
  const sourceOf = billSource(db)
  const bills = db.prepare(
    `SELECT d.sha256, d.source, t.attachment_of FROM obligations o
     JOIN documents d ON d.sha256 = o.doc_id
     LEFT JOIN document_text t ON t.sha256 = o.doc_id WHERE o.id = ?`
  )
  return (slots) => {
    const isStranger = strangerReader(db)
    return slots.map((slot) => {
      const parsed = parseSlot(slot)
      if (parsed.type === "time") return {}
      if (parsed.type === "mail") {
        const sender = authorOf(parsed.sha256)
        return sender === undefined ? {} : { sender }
      }
      const document = bills.get(Number(parsed.obligation))
      const source = (document && sourceOf(document)) ?? {}
      return isStranger(source.sender) ? { ...source, stranger: true } : source
    })
  }
}

/** The slot of the open bill that is due first of those that can start a routine. */
export const soonestBill = (
  db: DatabaseSync,
  routine: GateRoutine,
  timezone: string,
  now: Date
): string | undefined => openBills(db, routine, timezone, now)[0]?.slot

/** When the next bill that eido knows of starts a routine: none that had its run, or after its last date. */
export function nextBill(
  db: DatabaseSync,
  routine: GateRoutine,
  timezone: string,
  now: Date
): Date | undefined {
  const { id } = routine
  const [first] = openBills(db, routine, timezone, now)
    .filter(({ slot, at }) => {
      const { date } = localParts(at, timezone)
      return (
        at > now &&
        !hasRun(db, id, slot) &&
        endedBy(routine, { date, runs: 0 }) === undefined
      )
    })
    .sort((a, b) => a.at.getTime() - b.at.getTime())
  return first?.at
}

/** What a run is about: its document, and one name for everything about the same thing. */
export interface RunSubject {
  document: string
  subject: string
}

/**
 * A mail is about its thread and whoever wrote it, together: anyone can name a thread, so what waits
 * about one of them makes no way for another.
 */
export function subjectOfMail(db: DatabaseSync, sha256: string): RunSubject {
  const row = db
    .prepare(
      `SELECT d.source, t.thread_id FROM documents d JOIN document_text t ON t.sha256 = d.sha256
       WHERE d.sha256 = ?`
    )
    .get(sha256)
  const thread = row === undefined ? undefined : string(row, "thread_id")
  const about = [row?.["source"], thread ?? sha256, vouchedReader(db)(sha256)]
  // Hashed: a thread is named by an id its sender may have made up, of any length.
  return {
    document: sha256,
    subject: `thread:${sha256Hex(JSON.stringify(about))}`,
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
