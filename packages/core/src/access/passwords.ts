import type { DatabaseSync } from "node:sqlite"
import { holdsPassword } from "@eido/schemas"
import type { PasswordNotice, PasswordNoticeAnswer } from "@eido/schemas"
import { writeQueueFor } from "../db/write-queue"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import { withoutSecrets } from "./text"

// Notices when someone wrote a password down in a mail, a text or a note (ADR 0023), for one calm
// reminder that a password manager is a safer place. Only which item it was and when are kept:
// never the password, nor the words around it.

export const PASSWORD_NOTICE_PATH = "/password-notice"

/** Mails, texts, notes and the notes of to-dos: where people write things down for themselves. */
const SOURCES = ["gmail", "proton", "messages", "files", "things"]
const PER_READ = 100
const MAX_ITEMS = 5
const MAX_TITLE = 300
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
  // A newer version without the password: nothing to remind of any more.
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
      if (!isOff(db))
        for (const row of rows) {
          if (!SOURCES.includes(String(row["source"]))) continue
          const id = String(
            first.get(String(row["source_ref"]), String(row["source"]))?.[
              "sha256"
            ]
          )
          const title = typeof row["title"] === "string" ? row["title"] : ""
          if (holdsPassword(`${title}\n${String(row["body"])}`))
            found += Number(add.run(id, now().toISOString()).changes)
          else settle.run(id)
        }
      const position = Number(end["row"])
      move.run(position, position)
      return position
    })
    if (last === undefined) return found
  }
}

/** The items found and not put away yet, newest first. An item that is gone is left out. */
export function passwordNotice(db: DatabaseSync): PasswordNotice {
  if (isOff(db)) return { off: true, count: 0, items: [] }
  const rows = db
    .prepare(
      `SELECT v.sha256, v.source, t.title, t.occurred_at FROM password_finds p
       JOIN documents o ON o.sha256 = p.document_id
       JOIN documents v ON v.sha256 = (
         SELECT d.sha256 FROM documents d WHERE d.source_ref = o.source_ref
           AND d.source = o.source AND ${LIVE_DOCUMENT_PREDICATE}
         ORDER BY d.rowid DESC LIMIT 1)
       JOIN document_text t ON t.sha256 = v.sha256
       WHERE p.seen_at IS NULL
       ORDER BY COALESCE(t.occurred_at, v.ingested_at) DESC, v.sha256`
    )
    .all()
  return {
    off: false,
    count: rows.length,
    items: rows.slice(0, MAX_ITEMS).map((row) => {
      // A subject can hold the password itself.
      const title = withoutSecrets(
        typeof row["title"] === "string" ? row["title"] : ""
      ).trim()
      return {
        documentId: String(row["sha256"]),
        source: String(row["source"]),
        ...(title === "" ? {} : { title: title.slice(0, MAX_TITLE) }),
        ...(typeof row["occurred_at"] === "string"
          ? { occurredAt: row["occurred_at"].slice(0, MAX_DATE) }
          : {}),
      }
    }),
  }
}

/** Puts the items away, or turns the reminder off or on again. Returns the notice after it. */
export function answerPasswordNotice(
  db: DatabaseSync,
  { answer }: PasswordNoticeAnswer,
  now: Date
): Promise<PasswordNotice> {
  return writeQueueFor(db).run(() => {
    db.exec("SAVEPOINT password_notice")
    try {
      if (answer !== "on")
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
