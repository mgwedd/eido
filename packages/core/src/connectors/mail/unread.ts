import type { DatabaseSync } from "node:sqlite"
import { writeQueueFor } from "../../db/write-queue"
import { fillUnreadMail, getCursor } from "../../index/ingest"
import type { IndexedDocument } from "../../index/ingest"
import { asObject, optionalString, strings } from "../gmail/json"
import { MAIL_PARSER, UNREAD_MIME } from "./parse"

// Mail that could not be read is kept by its headers. After an update of the parser each such mail
// is read once more, the last stored first and a few in each sync. How far that has come is a row of the
// cursor table, under a name of its own: the rows of a mail connector say what it has synced.

const CONNECTOR = "mail-unread"

/** Most mails read again in one sync. */
export const UNREAD_PER_SYNC = 20

/** Whose mail: the source its documents have, and the account. */
export type Mailbox = { source: string; accountRef: string }

/** Where a connector that has to look for the mails goes on. */
export type Place = { folder: string; uidValidity?: string; from: number }

type Progress = {
  /** The parser that every mail is read with once. */
  parser: string
  /** Mails stored from this place on have had their turn, or were read by this parser at first. */
  before: number
  /** The mails whose turn it is, by document id. */
  wanted: string[]
  at?: Place
}

export type UnreadMail = {
  sha256: string
  sourceRef: string
  messageId: string | null
}

const streamOf = ({ source, accountRef }: Mailbox): string =>
  `${source}:${accountRef.trim().toLowerCase()}`

function placeOf(value: unknown): Place | undefined {
  const place = asObject(value)
  if (place === undefined) return undefined
  const folder = optionalString(place, "folder")
  const uidValidity = optionalString(place, "uidValidity")
  const from = place["from"]
  if (folder === undefined || typeof from !== "number") return undefined
  return { folder, from, ...(uidValidity === undefined ? {} : { uidValidity }) }
}

/** Null when none was noted, or what is there makes no sense: then all are read once more. */
function readProgress(db: DatabaseSync, mailbox: Mailbox): Progress | null {
  const stored = getCursor(db, CONNECTOR, streamOf(mailbox))
  if (stored === null) return null
  const value = asObject(JSON.parse(stored.cursor))
  if (value === undefined) return null
  const parser = optionalString(value, "parser")
  const before = value["before"]
  if (parser === undefined || typeof before !== "number") return null
  const at = placeOf(value["at"])
  return {
    parser,
    before,
    wanted: strings(value, "wanted"),
    ...(at === undefined ? {} : { at }),
  }
}

function save(db: DatabaseSync, mailbox: Mailbox, progress: Progress): void {
  db.prepare(
    `INSERT INTO cursors (connector, stream, cursor, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (connector, stream) DO UPDATE SET
       cursor = excluded.cursor, updated_at = excluded.updated_at`
  ).run(
    CONNECTOR,
    streamOf(mailbox),
    JSON.stringify(progress),
    new Date().toISOString()
  )
}

const UNREAD = `FROM documents d JOIN mail_message_mailboxes m ON m.sha256 = d.sha256
  WHERE d.source = ? AND m.mailbox_id = ? AND d.mime = '${UNREAD_MIME}'`

/**
 * Notes which mails a parser that is new here has to read again: those stored before now. Call it
 * before a sync brings in more, since this parser has read those already.
 */
export async function noteParser(
  db: DatabaseSync,
  mailbox: Mailbox,
  parser: string = MAIL_PARSER
): Promise<void> {
  if (readProgress(db, mailbox)?.parser === parser) return
  await writeQueueFor(db).run(() => {
    const last = db
      .prepare(`SELECT max(d.rowid) AS last ${UNREAD}`)
      .get(mailbox.source, mailbox.accountRef.trim().toLowerCase())?.["last"]
    save(db, mailbox, {
      parser,
      before: typeof last === "number" ? last + 1 : 0,
      wanted: [],
    })
  })
}

export type UnreadTurn = {
  /** The mails still to be read. */
  wanted: () => UnreadMail[]
  /**
   * Ends the turn of a mail. `documents` are the mail as it was read now and its attachments, or
   * nothing for one that is gone. True when it could be read, and is stored whole.
   */
  settle: (
    mail: UnreadMail,
    documents: readonly IndexedDocument[]
  ) => Promise<boolean>
  /** Where the connector left off looking in an earlier sync. */
  at: () => Place | undefined
  goOnAt: (at: Place) => Promise<void>
  /** Ends the turn of those that were nowhere to be found. */
  finish: () => Promise<void>
}

/** The mails whose turn it is, or undefined when all were read with this parser. */
export async function unreadTurn(
  db: DatabaseSync,
  mailbox: Mailbox
): Promise<UnreadTurn | undefined> {
  const begun = readProgress(db, mailbox)
  if (begun === null) return undefined
  let progress = begun
  const write = (next: Progress, first?: () => boolean): Promise<boolean> =>
    writeQueueFor(db).run(() => {
      db.exec("BEGIN IMMEDIATE")
      try {
        const done = first?.() ?? false
        save(db, mailbox, next)
        db.exec("COMMIT")
        progress = next
        return done
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    })
  if (progress.wanted.length === 0) {
    if (progress.before === 0) return undefined
    const rows = db
      .prepare(
        `SELECT d.sha256, d.rowid AS place ${UNREAD} AND d.rowid < ?
         ORDER BY d.rowid DESC LIMIT ${String(UNREAD_PER_SYNC)}`
      )
      .all(
        mailbox.source,
        mailbox.accountRef.trim().toLowerCase(),
        progress.before
      )
    await write({
      parser: progress.parser,
      before: Number(rows.at(-1)?.["place"] ?? 0),
      wanted: rows.map((row) => String(row["sha256"])),
    })
    if (rows.length === 0) return undefined
  }
  const mailOf = db.prepare(
    `SELECT d.source_ref, t.message_id FROM documents d
     JOIN document_text t ON t.sha256 = d.sha256 WHERE d.sha256 = ?`
  )
  return {
    wanted: () =>
      progress.wanted.flatMap((sha256) => {
        const row = mailOf.get(sha256)
        if (row === undefined) return []
        const messageId = row["message_id"]
        return [
          {
            sha256,
            sourceRef: String(row["source_ref"]),
            messageId: typeof messageId === "string" ? messageId : null,
          },
        ]
      }),
    settle: ({ sha256 }, [mail, ...attachments]) =>
      write(
        {
          ...progress,
          wanted: progress.wanted.filter((other) => other !== sha256),
        },
        () =>
          mail !== undefined &&
          mail.mime !== UNREAD_MIME &&
          fillUnreadMail(db, sha256, mail, attachments)
      ),
    at: () => progress.at,
    goOnAt: async (at) => {
      await write({ ...progress, at })
    },
    finish: async () => {
      const { parser, before } = progress
      await write({ parser, before, wanted: [] })
    },
  }
}

/**
 * What a source answers, or undefined when it cannot now: the mail sync before it has succeeded, so
 * the next one goes on from here.
 */
export async function answerOf<T>(
  call: () => Promise<T>
): Promise<{ value: T } | undefined> {
  try {
    return { value: await call() }
  } catch {
    return undefined
  }
}
