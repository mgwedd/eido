import type { DatabaseSync, SQLOutputValue } from "node:sqlite"
import { holdsPassword, secretsOf } from "@eido/schemas"
import type {
  PasswordNotice,
  PasswordNoticeAnswer,
  PasswordTidyAct,
} from "@eido/schemas"
import { writeQueueFor } from "../db/write-queue"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import { HIDDEN, MAX_TEXT, cutToWords, partsOf, withoutSecrets } from "./text"

// Notices when someone wrote a password down in a mail, a text or a note (ADR 0023), for one calm
// reminder that a password manager is a safer place. Only which item it was and when are kept:
// never the password, nor the words around it.

export const PASSWORD_NOTICE_PATH = "/password-notice"
export const PASSWORD_TIDY_PATH = "/password-notice/tidy"

/** Mails, texts, notes and the notes of to-dos: where people write things down for themselves. */
const SOURCES = ["gmail", "proton", "messages", "files", "things"]
const PER_READ = 100
const MAX_ITEMS = 5
const MAX_TITLE = 300
/** More of a title than this is never read. */
const MAX_READ_TITLE = 1000
const MAX_DATE = 40

const isOff = (db: DatabaseSync): boolean =>
  typeof db.prepare("SELECT off_at FROM password_notice WHERE id = 1").get()?.[
    "off_at"
  ] === "string"

/**
 * Looks at the documents stored since the last look. Returns how many new items hold a password.
 * An item is known by its first version, so an edit does not raise it again.
 */
export async function findPasswords(
  db: DatabaseSync,
  signal: AbortSignal,
  now: () => Date = () => new Date()
): Promise<number> {
  let found = 0
  const read = db.prepare(
    `SELECT t.rowid AS row, t.title, t.body, d.source, d.source_ref
     FROM document_text t JOIN documents d ON d.sha256 = t.sha256
     WHERE t.rowid > ? ORDER BY t.rowid LIMIT ${String(PER_READ)}`
  )
  const first = db.prepare(
    "SELECT sha256 FROM documents WHERE source_ref = ? AND source = ? ORDER BY rowid LIMIT 1"
  )
  const add = db.prepare(
    "INSERT OR IGNORE INTO password_finds (document_id, found_at) VALUES (?, ?)"
  )
  // A newer version without the password: nothing to remind of any more, also while reminders are off.
  const settle = db.prepare(
    "DELETE FROM password_finds WHERE document_id = ? AND seen_at IS NULL"
  )
  const move = db.prepare(
    "UPDATE password_notice SET scanned = ? WHERE id = 1 AND scanned < ?"
  )
  for (;;) {
    // Between reads, so a first sync of years of mail does not hold up the API.
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (signal.aborted) return found
    const last = await writeQueueFor(db).run(() => {
      const from = Number(
        db.prepare("SELECT scanned FROM password_notice WHERE id = 1").get()?.[
          "scanned"
        ]
      )
      const rows = read.all(from)
      const end = rows.at(-1)
      if (end === undefined) return undefined
      const off = isOff(db)
      for (const row of rows) {
        if (!SOURCES.includes(String(row["source"]))) continue
        const id = String(
          first.get(String(row["source_ref"]), String(row["source"]))?.[
            "sha256"
          ]
        )
        if (!holdsPassword(`${titleOf(row)}\n${String(row["body"])}`))
          settle.run(id)
        else if (!off) found += Number(add.run(id, now().toISOString()).changes)
      }
      const position = Number(end["row"])
      move.run(position, position)
      return position
    })
    if (last === undefined) return found
  }
}

/** The found items in their newest version. An item that is gone is left out. */
const FOUND = `SELECT v.sha256, v.source, v.source_ref, t.title, t.body, t.occurred_at,
    t.attachment_of, p.seen_at
  FROM password_finds p
  JOIN documents o ON o.sha256 = p.document_id
  JOIN documents v ON v.sha256 = (
    SELECT d.sha256 FROM documents d WHERE d.source_ref = o.source_ref
      AND d.source = o.source AND ${LIVE_DOCUMENT_PREDICATE}
    ORDER BY d.rowid DESC LIMIT 1)
  JOIN document_text t ON t.sha256 = v.sha256`

type FoundRow = Readonly<Record<string, SQLOutputValue>>

/** The find that `documentId`, any version of an item, belongs to. */
const FIND_OF = `SELECT p.document_id FROM documents asked
  JOIN documents f ON f.source = asked.source AND f.source_ref = asked.source_ref
  JOIN password_finds p ON p.document_id = f.sha256 WHERE asked.sha256 = ?`

const titleOf = (row: FoundRow): string =>
  typeof row["title"] === "string" ? row["title"] : ""

/** An item put away stays found, so whether it still holds a password is asked again. */
function foundRow(db: DatabaseSync, documentId: string): FoundRow | undefined {
  const row = db
    .prepare(`${FOUND} WHERE p.document_id = (${FIND_OF})`)
    .get(documentId)
  return row !== undefined &&
    holdsPassword(`${titleOf(row)}\n${String(row["body"])}`)
    ? row
    : undefined
}

/** Anyone can send a mail or a text, so less of one is read for its name. */
const MAX_SENT = 20_000
const POINTED_AT =
  "(?:subject|title|heading|header|file ?name|above|top|betreff|objet|asunto|oggetto)"
const WORD_FOR_IT = "(?:pass|kennwort|contrase|\\bpin\\b|code|log-?in)"
/** "The password is in the subject": the text only says where it is. */
const POINTS_AT_TITLE = new RegExp(
  `${WORD_FOR_IT}[^\\n]{0,60}\\b${POINTED_AT}\\b|\\b${POINTED_AT}\\b[^\\n]{0,60}${WORD_FOR_IT}`,
  "iu"
)

/** Every password an item gives away, or undefined when its title may be one that is not told. */
type Told = readonly string[] | undefined

/** By version, whose text never changes. Reading one can take long, and lists ask again and again. */
const remembered = new WeakMap<DatabaseSync, Map<string, { told: Told }>>()
const MOST_REMEMBERED = 1000

function toldBy(db: DatabaseSync, documentId: string): Told {
  const all = remembered.get(db) ?? new Map<string, { told: Told }>()
  remembered.set(db, all)
  const known = all.get(documentId)
  if (known !== undefined) return known.told
  const row = db
    .prepare(
      "SELECT d.source, t.title, t.body FROM documents d JOIN document_text t ON t.sha256 = d.sha256 WHERE d.sha256 = ?"
    )
    .get(documentId)
  if (row === undefined) return []
  const title = titleOf(row).slice(0, MAX_READ_TITLE)
  const body = String(row["body"])
  const own = row["source"] === "files" || row["source"] === "things"
  const told =
    body.length > (own ? MAX_TEXT : MAX_SENT) || POINTS_AT_TITLE.test(body)
      ? undefined
      : secretsOf(partsOf({ title, text: body }))
  // An empty text can still be filled in, once a file is read.
  if (body === "") return told
  all.set(documentId, { told })
  const oldest = all.keys().next().value
  if (all.size > MOST_REMEMBERED && oldest !== undefined) all.delete(oldest)
  return told
}

const MOST_NEAR = 5
/** What a password was found in: an item, what is attached to it, or what it is attached to. */
const NEAR_FINDS = `SELECT f.sha256 FROM documents d LEFT JOIN document_text t ON t.sha256 = d.sha256
    CROSS JOIN documents f ON f.source_ref IN (d.source_ref, t.attachment_of) AND f.source = d.source
    CROSS JOIN password_finds p ON p.document_id = f.sha256
  WHERE d.sha256 = ?1
  UNION
  SELECT f.sha256 FROM documents d CROSS JOIN document_text a ON a.attachment_of = d.source_ref
    CROSS JOIN documents f ON f.sha256 = a.sha256 AND f.source = d.source
    CROSS JOIN password_finds p ON p.document_id = f.sha256
  WHERE d.sha256 = ?1
  LIMIT ${String(MOST_NEAR + 1)}`

/**
 * A word that could be a password: letters with a digit or a sign among them, or a number that is no
 * year. What says so can stand where nobody reads it for a name, such as in another version.
 */
const COULD_BE_ONE =
  /(?<!\S)(?=\S{4,})(?!(?:19|20)\d{2}(?!\S)|\d{1,4}(?:[-/.]\d{1,4}){1,2}(?!\S))(?=\S*\d|\S*\p{L}[!@#$%^&*+=_~]\S*\p{L})\S+/gu

/**
 * The name to list an item by: its title. Where a password was found, in it or in the mail or an
 * attachment it belongs with, that is without what they give away and without every word that could
 * be one, or null when that is not enough.
 */
export function documentName(
  db: DatabaseSync,
  documentId: string,
  title: string | null
): string | null {
  if (title === null) return null
  const near = db
    .prepare(NEAR_FINDS)
    .all(documentId)
    .map((row) => String(row["sha256"]))
  if (near.length === 0) return title
  if (near.length > MOST_NEAR) return null
  const given: string[] = []
  for (const one of new Set([documentId, ...near])) {
    const told = toldBy(db, one)
    if (told === undefined) return null
    given.push(...told)
  }
  return cutToWords(
    withoutSecrets(title.slice(0, MAX_READ_TITLE), { given }).replace(
      COULD_BE_ONE,
      (word) => (word.includes(HIDDEN) ? word : HIDDEN)
    ),
    MAX_TITLE
  )
}

export interface PasswordMessage {
  connector: "gmail" | "proton"
  /** The id the mailbox knows it by. */
  messageId: string
  sha256: string
  acts: PasswordTidyAct[]
}

/**
 * The mail an item is, or is attached to, and what the mailbox lets eido propose for it. Both
 * mailboxes find a message by the reference it was stored under.
 */
function messageOf(
  db: DatabaseSync,
  row: FoundRow
): PasswordMessage | undefined {
  const connector = row["source"]
  if (connector !== "gmail" && connector !== "proton") return undefined
  const found = db
    .prepare(
      `SELECT d.sha256, d.source_ref, EXISTS (
         SELECT 1 FROM mail_inbox_state s
         WHERE s.source = d.source AND s.source_ref = d.source_ref) AS inbox
       FROM documents d
       WHERE d.source = ? AND d.source_ref = ? ORDER BY d.rowid DESC LIMIT 1`
    )
    .get(connector, row["attachment_of"] ?? row["source_ref"] ?? null)
  if (found === undefined) return undefined
  return {
    connector,
    messageId: String(found["source_ref"]),
    sha256: String(found["sha256"]),
    acts:
      connector === "gmail" && found["inbox"] === 1
        ? ["archive", "trash"]
        : ["trash"],
  }
}

function toItem(
  db: DatabaseSync,
  row: FoundRow
): PasswordNotice["items"][number] {
  const documentId = String(row["sha256"])
  const title = documentName(db, documentId, titleOf(row))?.trim() ?? ""
  return {
    documentId,
    source: String(row["source"]),
    ...(title === "" ? {} : { title }),
    ...(typeof row["occurred_at"] === "string"
      ? { occurredAt: row["occurred_at"].slice(0, MAX_DATE) }
      : {}),
    acts: messageOf(db, row)?.acts ?? [],
  }
}

/** The items found and not put away yet, newest first. */
export function passwordNotice(db: DatabaseSync): PasswordNotice {
  if (isOff(db)) return { off: true, count: 0, items: [] }
  const waiting = `${FOUND} WHERE p.seen_at IS NULL`
  const items = db
    .prepare(
      `${waiting} ORDER BY COALESCE(t.occurred_at, v.ingested_at) DESC, v.sha256
       LIMIT ${String(MAX_ITEMS)}`
    )
    .all()
    .map((row) => toItem(db, row))
  const count = Number(
    db.prepare(`SELECT count(*) AS n FROM (${waiting})`).get()?.["n"]
  )
  return { off: false, count, items }
}

/** One item, put away or not; undefined when there is no password in it, or none any more. */
export function passwordItem(
  db: DatabaseSync,
  documentId: string
): PasswordNotice | undefined {
  const row = foundRow(db, documentId)
  return row === undefined
    ? undefined
    : {
        off: isOff(db),
        count: row["seen_at"] === null ? 1 : 0,
        items: [toItem(db, row)],
      }
}

/** The mail a password was found in, for the owner to archive or trash. */
export function passwordMessage(
  db: DatabaseSync,
  documentId: string
): PasswordMessage | undefined {
  const row = foundRow(db, documentId)
  return row === undefined ? undefined : messageOf(db, row)
}

/**
 * Puts the items away, or only the one named, or turns the reminder off or on again. Returns the
 * notice after it.
 */
export function answerPasswordNotice(
  db: DatabaseSync,
  { answer, documentId }: PasswordNoticeAnswer,
  now: Date
): Promise<PasswordNotice> {
  return writeQueueFor(db).run(() => {
    db.exec("SAVEPOINT password_notice")
    try {
      if (documentId !== undefined)
        db.prepare(
          `UPDATE password_finds SET seen_at = ?
           WHERE seen_at IS NULL AND document_id = (${FIND_OF})`
        ).run(now.toISOString(), documentId)
      else if (answer !== "on")
        db.prepare(
          "UPDATE password_finds SET seen_at = ? WHERE seen_at IS NULL"
        ).run(now.toISOString())
      if (answer !== "seen")
        db.prepare("UPDATE password_notice SET off_at = ? WHERE id = 1").run(
          answer === "off" ? now.toISOString() : null
        )
      db.exec("RELEASE password_notice")
    } catch (error) {
      db.exec("ROLLBACK TO password_notice")
      db.exec("RELEASE password_notice")
      throw error
    }
    return passwordNotice(db)
  })
}
