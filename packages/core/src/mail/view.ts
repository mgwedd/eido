import type { DatabaseSync } from "node:sqlite"
import type { CoreApiMailThread } from "@eido/schemas"
import { ownerAddresses } from "../connectors/mail/sent"
import { counterpartyReader } from "../index/counterparty"
import { chatOf, isConversation } from "../prepared/conversation"
import { HAS_ATTACHMENT, IS_MAIL, UNREAD } from "./filter"
import { senderKey } from "./marks"
import { storedSignals } from "./signals"
import { messageReader, placeOf, shortAddress } from "./threads"
import type { Place } from "./threads"

// One thread, or one text conversation, to read (#1425): the newest messages, oldest first.

const MAX_MESSAGES = 100
const MAX_BODY = 50_000
const MAX_LIST = 100
const MAX_NAME = 300
const MAX_MIME = 200

type Message = CoreApiMailThread["messages"][number]
type Row = Record<string, unknown>
const string = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null

const cut = (body: string): Pick<Message, "text" | "textCut"> => ({
  text: body.slice(0, MAX_BODY),
  textCut: body.length > MAX_BODY,
})

/** The place of a mail or text, or of the mail an attachment came with. */
function placeFor(db: DatabaseSync, doc: string): Place | undefined {
  const columns = `d.sha256, d.source, d.entity_id, d.mime, t.thread_id, t.attachment_of,
    EXISTS (SELECT 1 FROM message_facts f WHERE f.sha256 = d.sha256) AS is_text`
  const from = `FROM documents d JOIN document_text t ON t.sha256 = d.sha256`
  const row = db
    .prepare(`SELECT ${columns} ${from} WHERE d.sha256 = ?`)
    .get(doc)
  const attachedTo = string(row?.["attachment_of"])
  const message =
    attachedTo === null
      ? row
      : db
          .prepare(
            `SELECT ${columns} ${from} WHERE d.source = ? AND d.source_ref = ?`
          )
          .get(String(row?.["source"]), attachedTo)
  return message !== undefined &&
    (message["mime"] === "message/rfc822" || message["is_text"] === 1)
    ? placeOf(message)
    : undefined
}

function mailMessages(
  db: DatabaseSync,
  { key, sha256 }: Place,
  own: ReadonlySet<string>
): { total: number; messages: Message[] } {
  const where =
    key === null
      ? { sql: "t.sha256 = ?", values: [sha256] }
      : {
          // The + keeps SQLite off the entity index, which holds nearly every document.
          sql: "t.thread_id = ? AND d.source = ? AND +d.entity_id IS ?",
          values: [key.threadId, key.source, key.entityId],
        }
  const from = `FROM document_text t JOIN documents d ON d.sha256 = t.sha256
    WHERE ${where.sql} AND ${IS_MAIL}`
  const rows = db
    .prepare(
      `SELECT d.sha256, d.source, d.source_ref, t.body, t.occurred_at,
         ${UNREAD} AS unread, ${HAS_ATTACHMENT} AS attachment ${from}
       ORDER BY COALESCE(t.occurred_at, '') DESC, d.ingested_at DESC, d.sha256 DESC LIMIT ?`
    )
    .all(...where.values, MAX_MESSAGES)
    .reverse()
  const total = Number(
    db.prepare(`SELECT count(*) AS total ${from}`).get(...where.values)?.[
      "total"
    ]
  )
  const addresses = db.prepare(
    "SELECT address FROM mail_addresses WHERE sha256 = ? AND role = ? ORDER BY position LIMIT ?"
  )
  const attachments = db.prepare(
    `SELECT d.sha256, d.mime, t.title FROM document_text t
     JOIN documents d ON d.sha256 = t.sha256
     WHERE t.attachment_of = ? AND d.source = ? ORDER BY d.source_ref LIMIT ?`
  )
  const nameOf = counterpartyReader(db)
  const messages = rows.map((row): Message => {
    const sha = String(row["sha256"])
    const parties = (role: "from" | "to" | "cc"): Message["to"] =>
      addresses.all(sha, role, MAX_LIST).map((entry) => {
        const address = String(entry["address"])
        return {
          name: nameOf(sha, address, role === "from" ? "owed" : "waiting"),
          address: shortAddress(address),
        }
      })
    const sender = parties("from")[0] ?? { name: null, address: null }
    return {
      documentId: sha,
      fromOwner: sender.address !== null && own.has(senderKey(sender.address)),
      sender,
      to: parties("to"),
      cc: parties("cc"),
      date: string(row["occurred_at"]),
      ...cut(String(row["body"])),
      unread: row["unread"] === null ? null : row["unread"] === 1,
      attachments:
        row["attachment"] === 1
          ? attachments
              .all(String(row["source_ref"]), String(row["source"]), MAX_LIST)
              .map((file) => ({
                documentId: String(file["sha256"]),
                name: (string(file["title"]) ?? "").slice(0, MAX_NAME),
                mime: string(file["mime"])?.slice(0, MAX_MIME) ?? null,
              }))
          : [],
      signals: storedSignals(db, sha),
    }
  })
  return { total, messages }
}

/** The names and types a text states for its attachments; their content is not indexed. */
function textAttachments(stored: string): Message["attachments"] {
  const list: unknown = JSON.parse(stored)
  if (!Array.isArray(list)) return []
  return list.slice(0, MAX_LIST).map((file: unknown) => {
    const facts: Row =
      typeof file === "object" && file !== null ? { ...file } : {}
    return {
      documentId: null,
      name: (string(facts["name"]) ?? "").slice(0, MAX_NAME),
      mime: string(facts["mime"])?.slice(0, MAX_MIME) ?? null,
    }
  })
}

function textMessages(
  db: DatabaseSync,
  key: NonNullable<Place["key"]>
): { total: number; messages: Message[] } {
  const from = `FROM message_facts f JOIN documents d ON d.sha256 = f.sha256
    JOIN document_text t ON t.sha256 = f.sha256 WHERE f.chat = ? AND d.entity_id IS ?`
  const values = [chatOf(key), key.entityId]
  const nameOf = counterpartyReader(db)
  const messages = db
    .prepare(
      `SELECT f.sha256, f.sender, f.from_me, f.attachments_json, t.body, t.occurred_at ${from}
       ORDER BY t.occurred_at DESC, f.from_me DESC, f.sha256 DESC LIMIT ?`
    )
    .all(...values, MAX_MESSAGES)
    .reverse()
    .map((row): Message => {
      const sender = string(row["sender"])
      return {
        documentId: String(row["sha256"]),
        fromOwner: row["from_me"] === 1,
        sender: {
          name: nameOf(String(row["sha256"]), sender, "owed"),
          address: sender === null ? null : shortAddress(sender),
        },
        to: [],
        cc: [],
        date: string(row["occurred_at"]),
        ...cut(String(row["body"])),
        unread: null,
        attachments: textAttachments(String(row["attachments_json"])),
        signals: [],
      }
    })
  const total = db.prepare(`SELECT count(*) AS total ${from}`).get(...values)
  return { total: Number(total?.["total"]), messages }
}

/** The thread a document belongs to, or undefined when it is no mail or text that is still there. */
export function mailThread(
  db: DatabaseSync,
  doc: string,
  configured: readonly string[]
): CoreApiMailThread | undefined {
  const place = placeFor(db, doc)
  if (place === undefined) return undefined
  if (place.key !== null && isConversation(place.key))
    return {
      kind: "text",
      subject: null,
      account: null,
      ...textMessages(db, place.key),
    }
  const { total, messages } = mailMessages(
    db,
    place,
    ownerAddresses(db, configured)
  )
  const newest = messages.at(-1)?.documentId ?? place.sha256
  const read = messageReader(db, null)
  return {
    kind: "mail",
    subject: read.headline(newest, "mail"),
    account: read.account(newest),
    total,
    messages,
  }
}
