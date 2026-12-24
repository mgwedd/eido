import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { MESSAGES_CONNECTOR } from "../connectors/messages/sync"
import { addDays, localParts } from "../brief/local-time"
import { normalize, tokenize } from "../index/text"
import { firstInstantOf } from "../triage/day"

// What the query of GET /mail asks for, and the SQL conditions it becomes (#1425). They name the
// aliases `t` (document_text) and `d` (documents). What the owner typed is always a bound value.

/** The days the list covers when nothing asks for more. */
const DEFAULT_DAYS = 30
const MAX_QUERY = 200
const MAX_PERSON = 320
/** Fewer digits than this are a word to find, not the end of a phone number. */
const MIN_PHONE_DIGITS = 7

/** A real calendar day ("2026-02-30" is not one), in the years mail can be from. */
const isDay = (value: string): boolean =>
  /^[12]\d{3}-\d{2}-\d{2}$/.test(value) && addDays(value, 0) === value

export interface MailFilter {
  /** The words to find, or null without a search. No words at all find nothing. */
  terms: string[] | null
  account: string | null
  person: string | null
  /** The first day covered, or null for everything indexed. */
  since: string | null
  /** The instants of the day range, to the second: from `after`, up to `before`. */
  after: string | null
  before: string | null
  unread: boolean
  texts: boolean
  attachment: boolean
  /** A search or a day was given: mail that left the inbox and sent mail are listed too. */
  search: boolean
}

type FieldError = { field: string; message: string }
type FilterResult =
  { ok: true; filter: MailFilter } | { ok: false; fields: FieldError[] }

export function parseMailFilter(
  params: URLSearchParams,
  now: Date,
  timezone: string
): FilterResult {
  const fields: FieldError[] = []
  const text = (name: string, max: number): string | null => {
    const value = params.get(name)?.trim() ?? ""
    if (value.length > max)
      fields.push({
        field: name,
        message: `must be at most ${String(max)} characters`,
      })
    return value === "" ? null : value
  }
  const day = (name: string): string | null => {
    const value = text(name, MAX_QUERY)
    if (value === null || isDay(value)) return value
    fields.push({ field: name, message: "must be a day, YYYY-MM-DD" })
    return null
  }
  const flag = (name: string): boolean => {
    const value = text(name, MAX_QUERY)
    if (value !== null && value !== "1")
      fields.push({ field: name, message: "must be 1" })
    return value === "1"
  }
  const q = text("q", MAX_QUERY)
  const account = text("account", MAX_PERSON)
  const person = text("person", MAX_PERSON)
  const from = day("from")
  const to = day("to")
  const unread = flag("unread")
  const texts = flag("texts")
  const attachment = flag("attachment")
  if (fields.length > 0) return { ok: false, fields }

  const search = [q, person, from, to].some((value) => value !== null)
  const since = search
    ? from
    : addDays(localParts(now, timezone).date, -DEFAULT_DAYS)
  const startOf = (date: string): string =>
    // Whole seconds, so that both ways of writing a time compare the same.
    new Date(firstInstantOf(date, timezone)).toISOString().slice(0, 19)
  return {
    ok: true,
    filter: {
      terms: q === null ? null : [...new Set(tokenize(q))],
      account: account?.toLowerCase() ?? null,
      person,
      since,
      after: since === null ? null : startOf(since),
      before: to === null ? null : startOf(addDays(to, 1)),
      unread,
      texts,
      attachment,
      search,
    },
  }
}

export interface Conditions {
  sql: string
  values: SQLInputValue[]
}

/** A message, not an attachment: one of those has no date, so only undated mail reads the long row. */
export const IS_MAIL =
  "(d.mime = 'message/rfc822' AND (t.occurred_at IS NOT NULL OR t.attachment_of IS NULL))"
/** A text that is still there: a removed one has no facts. */
const IS_TEXT = `(d.source = '${MESSAGES_CONNECTOR}'
  AND EXISTS (SELECT 1 FROM message_facts f WHERE f.sha256 = t.sha256))`

// CROSS JOIN keeps this order: without statistics SQLite would read the whole inbox per message.
/** 1 when unread in a mailbox, 0 when read, NULL when the message is in no inbox core knows. */
export const UNREAD = `(SELECT max(s.unread) FROM mail_message_mailboxes m
  CROSS JOIN mail_inbox_state s
    ON s.source = d.source AND s.mailbox_id = m.mailbox_id AND s.source_ref = d.source_ref
  WHERE m.sha256 = t.sha256)`

/** The same as `UNREAD = 1`, from the few that are unread rather than for every message. */
const IS_UNREAD = `+t.sha256 IN (SELECT d.sha256 FROM mail_inbox_state s
  CROSS JOIN documents d ON d.source_ref = s.source_ref AND d.source = s.source
  CROSS JOIN mail_message_mailboxes m ON m.sha256 = d.sha256 AND m.mailbox_id = s.mailbox_id
  WHERE s.unread = 1)`

/**
 * Known to have left the inbox: each of its mailboxes was read back to its day after core stored the
 * message, and has it not. A message stored since that read is in no state yet, so nothing is known.
 */
export const LEFT_INBOX = `(${UNREAD} IS NULL
  AND EXISTS (SELECT 1 FROM mail_message_mailboxes m WHERE m.sha256 = t.sha256)
  AND NOT EXISTS (SELECT 1 FROM mail_message_mailboxes m WHERE m.sha256 = t.sha256
    AND NOT EXISTS (SELECT 1 FROM mail_inbox_reads r
      WHERE r.source = d.source AND r.mailbox_id = m.mailbox_id
        AND t.occurred_at >= r.since AND d.ingested_at < r.read_at)))`

export const HAS_ATTACHMENT =
  "EXISTS (SELECT 1 FROM document_text a WHERE a.attachment_of = d.source_ref)"

const LISTED = "IN (SELECT value FROM json_each(?))"

const strings = (db: DatabaseSync, sql: string): string[] =>
  db
    .prepare(sql)
    .all()
    .map((row) => String(row["value"]))

/** The stored values that hold every one of the words, each as a whole word. */
const holding = (values: readonly string[], words: readonly string[]) =>
  values.filter((value) => {
    const plain = normalize(value)
    if (!words.every((word) => plain.includes(word))) return false
    const own = new Set(tokenize(value))
    return words.every((word) => own.has(word))
  })

/** The rows with a word, one query per word: subject, body, sender or an attachment's name. */
function termQueries(db: DatabaseSync, terms: readonly string[]) {
  const addresses = strings(
    db,
    "SELECT DISTINCT lower(trim(address)) AS value FROM mail_addresses WHERE role = 'from'"
  )
  const names = strings(
    db,
    "SELECT DISTINCT name AS value FROM name_keys WHERE role = 'from'"
  )
  const handles = strings(
    db,
    "SELECT DISTINCT sender AS value FROM message_facts WHERE sender IS NOT NULL"
  )
  const files = strings(
    db,
    `SELECT DISTINCT json_extract(a.value, '$.name') AS value
     FROM message_facts f, json_each(f.attachments_json) a
     WHERE f.attachments_json <> '[]' AND json_extract(a.value, '$.name') IS NOT NULL`
  )
  return terms.map((term): Conditions => {
    const among = (values: readonly string[]): string =>
      JSON.stringify(holding(values, [term]))
    return {
      // A term is letters and digits only, so quoting it makes a safe FTS5 phrase.
      sql: `SELECT rowid AS id FROM document_fts WHERE document_fts MATCH ?
        UNION ALL SELECT rowid FROM document_text WHERE sha256 IN (
          SELECT sha256 FROM mail_addresses WHERE lower(trim(address)) ${LISTED} AND role = 'from'
          UNION ALL SELECT sha256 FROM name_keys WHERE role = 'from' AND name ${LISTED}
          UNION ALL SELECT sha256 FROM message_facts WHERE sender ${LISTED}
          UNION ALL SELECT f.sha256 FROM message_facts f, json_each(f.attachments_json) a
            WHERE f.attachments_json <> '[]' AND json_extract(a.value, '$.name') ${LISTED}
          UNION ALL SELECT p.sha256 FROM document_text a INDEXED BY document_text_attachment_of
            CROSS JOIN documents c ON c.sha256 = a.sha256
            CROSS JOIN documents p ON p.source_ref = a.attachment_of AND p.source = c.source
            WHERE a.attachment_of IS NOT NULL
              AND +a.rowid IN (SELECT rowid FROM document_fts WHERE document_fts MATCH ?))`,
      values: [
        `"${term}"`,
        among(addresses),
        among(names),
        among(handles),
        among(files),
        `title : "${term}"`,
      ],
    }
  })
}

/** The rows with anyone of this name, address or number on the mail or in the conversation. */
function personQuery(db: DatabaseSync, person: string): Conditions {
  const wanted = person.toLowerCase()
  const words = tokenize(person)
  const digits = /^[+\d\s().-]+$/u.test(person)
    ? person.replace(/\D/gu, "").replace(/^0+/u, "")
    : ""
  const find = (values: readonly string[]): string[] => {
    if (wanted.includes("@"))
      return values.filter((value) => value.toLowerCase() === wanted)
    if (digits.length >= MIN_PHONE_DIGITS)
      return values.filter((value) =>
        value.replace(/\D/gu, "").endsWith(digits)
      )
    return words.length === 0 ? [] : holding(values, words)
  }
  const chats = db
    .prepare("SELECT DISTINCT chat, sender FROM message_facts")
    .all()
    .filter((row) => {
      const chat = String(row["chat"])
      // A direct conversation names the other person, also while only the owner has written.
      const direct = chat.includes(";-;") ? chat.split(";-;").slice(1) : []
      const sender = row["sender"]
      return (
        find([...direct, ...(typeof sender === "string" ? [sender] : [])])
          .length > 0
      )
    })
    .map((row) => String(row["chat"]))
  return {
    sql: `SELECT rowid AS id FROM document_text WHERE sha256 IN (
      SELECT sha256 FROM mail_addresses WHERE lower(trim(address)) ${LISTED}
      UNION ALL SELECT sha256 FROM name_keys WHERE name ${LISTED}
      UNION ALL SELECT sha256 FROM message_facts WHERE chat ${LISTED})`,
    values: [
      JSON.stringify(
        find(
          strings(
            db,
            "SELECT DISTINCT lower(trim(address)) AS value FROM mail_addresses"
          )
        )
      ),
      JSON.stringify(
        find(strings(db, "SELECT DISTINCT name AS value FROM name_keys"))
      ),
      JSON.stringify(chats),
    ],
  }
}

/** One condition for the rows that all of these find. They are looked up here, once per list. */
function foundBy(db: DatabaseSync, queries: readonly Conditions[]): Conditions {
  const rows = db
    .prepare(
      `SELECT json_group_array(id) AS ids FROM (${queries
        .map(({ sql }) => `SELECT id FROM (${sql})`)
        .join(" INTERSECT ")})`
    )
    .get(...queries.flatMap(({ values }) => values))
  // The + keeps the caller's own order of reading: by date, or by thread.
  return {
    sql: `+t.rowid ${LISTED}`,
    values: [String(rows?.["ids"])],
  }
}

/** Every filter the owner set, as conditions that all have to hold; none for a list with none. */
export function filterConditions(
  db: DatabaseSync,
  filter: MailFilter
): Conditions[] {
  const conditions: Conditions[] = []
  const add = (sql: string, ...values: SQLInputValue[]): void => {
    conditions.push({ sql, values })
  }
  if (filter.search && filter.after !== null)
    add("t.occurred_at >= ?", filter.after)
  if (filter.before !== null) add("t.occurred_at < ?", filter.before)
  if (filter.texts) add(IS_TEXT)
  if (filter.unread) add(IS_UNREAD)
  if (filter.account !== null)
    add(
      `EXISTS (SELECT 1 FROM mail_message_mailboxes m
         WHERE m.sha256 = t.sha256 AND m.mailbox_id = ?)`,
      filter.account
    )
  if (filter.attachment)
    add(
      `(${HAS_ATTACHMENT} OR EXISTS (SELECT 1 FROM message_facts f
         WHERE f.sha256 = t.sha256 AND f.attachments_json <> '[]'))`
    )
  const queries = [
    ...(filter.person === null ? [] : [personQuery(db, filter.person)]),
    ...(filter.terms === null ? [] : termQueries(db, filter.terms)),
  ]
  if (queries.length > 0) conditions.unshift(foundBy(db, queries))
  // A search with no words in it finds nothing.
  if (filter.terms?.length === 0) add("0")
  return conditions
}

export const IS_MESSAGE = `(${IS_MAIL} OR ${IS_TEXT})`

/** What the plain list adds: the newest days, without mail known to have left the inbox. */
export const defaultConditions = (filter: MailFilter): Conditions[] =>
  filter.search
    ? []
    : [
        { sql: "t.occurred_at >= ?", values: [filter.after] },
        { sql: `NOT ${LEFT_INBOX}`, values: [] },
      ]
