import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { getCursor, ingestBatch } from "../../index/index"
import type { IndexedDocument } from "../../index/index"
import { ingestEntityId } from "../ingest-entity"
import { writeQueueFor } from "../../db/write-queue"
import type { IngestAccount, IngestEntities } from "../ingest-entity"
import type { ProtonConfig } from "./config"
import { CONNECTOR_NAME } from "./manifest"
import {
  isPdfMime,
  isTextMime,
  parseMessage,
  attachmentText,
} from "../mail/parse"
import type { ParsedMessage } from "../mail/parse"
import { pdfAttachmentText } from "../mail/pdf-text"
import type { Parser } from "../../parsers/index"
import { extractAddresses, sharedRef, storedAddresses } from "../reply-target"
import type { StoredAddress } from "../reply-target"
import { vouchedAuthor } from "../mail/auth-results"
import { computeMailSignals } from "../mail/phishing"
import {
  PROTON_SENT_FOLDER,
  markSentComplete,
  recordSentMail,
  recordSentSenders,
} from "../mail/sent"
import { refreshInboxState } from "../mail/inbox-state"
import { readProtonInboxState } from "./inbox-state"
import { callSource } from "./source"
import type { ProtonMailSource } from "./source"
import { healthAwareSyncRunner } from "../health-aware-sync"
import type { ConnectorHealthReader } from "../health-aware-sync"

export const CONNECTOR = "proton"

export type SyncOptions = {
  /** Reads PDF attachments. Without it a PDF is indexed with no text. */
  parser?: Parser
  /** Called after each batch commits, with the documents that batch submitted. */
  onIngested?: (documents: readonly IndexedDocument[]) => void
  /** Most already indexed messages one folder run reads again for a PDF. Defaults to `REPARSE_LIMIT`. */
  reparseLimit?: number
}

/**
 * How many already indexed messages one folder run reads again, on a full sync, to backfill the
 * pages of a PDF indexed before PDF parsing. A message whose PDF never parses is retried on each
 * full sync, so the bound keeps a run's parser work finite.
 */
export const REPARSE_LIMIT = 50

export type FolderSyncResult = {
  folder: string
  inserted: number
  skipped: number
  /** True when UIDVALIDITY changed and the folder was read again from the start. */
  resynced: boolean
}

/**
 * Domains the owner has corresponded with: every sender and recipient domain in stored Proton mail
 * that raised no signal itself, so a phishing sender cannot make its own domain familiar.
 */
function correspondentDomains(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare(
      `SELECT DISTINCT lower(substr(a.address, instr(a.address, '@') + 1)) AS domain
       FROM mail_addresses a JOIN documents d ON d.sha256 = a.sha256
       WHERE d.source = ? AND a.role IN ('from', 'to', 'cc')
         AND NOT EXISTS (SELECT 1 FROM mail_message_signals s WHERE s.sha256 = a.sha256)`
    )
    .all(CONNECTOR)
  return new Set(rows.map((r) => String(r["domain"])))
}

const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex")

function skippedDocument(
  folder: string,
  uidValidity: string,
  uid: number,
  entityId: string
): IndexedDocument {
  const sourceRef = `proton:skipped:${folder}:${uidValidity}:${uid}`
  return {
    sha256: sha256(sourceRef),
    source: CONNECTOR,
    sourceRef,
    mime: "application/x-eido-proton-skipped",
    entityId,
    title: "Oversized Proton message",
    body: "This message exceeds the Proton Bridge 25 MiB size limit and was not indexed.",
  }
}

/** What tells a stored mail from another one with its Message-ID. */
interface Copy {
  sha256: string
  sourceRef: string
  /** Read from the mailbox that is being synced. */
  here: boolean
  /** Read from the owner's sent folder. */
  sent: boolean
  author?: string
  /** What it says, whatever the hosts on its way wrote around that. */
  content: string
}

const contentOf = (
  mail: { title: string; body: string; date: string | null },
  addresses: readonly StoredAddress[],
  attachments: readonly { title: string; mime: string; body: string }[]
): string =>
  JSON.stringify([
    mail.title,
    mail.body,
    mail.date,
    addresses.map(({ role, address }) => `${role}:${address}`).sort(),
    // The text of any other file comes from a parser, which may not have read it yet.
    attachments
      .map(({ title, mime, body }) =>
        JSON.stringify([title, mime, isTextMime(mime) ? body : ""])
      )
      .sort(),
  ])

/**
 * Whether a mail that was read is the one that is stored. Anyone can put the Message-ID of another
 * mail on theirs, so it takes the same author that a host vouched for, or the same content. Only
 * what lies in the sent folder is the owner's: a copy from elsewhere never stands for it.
 */
function sameMail(read: Copy, stored: Copy): boolean {
  if (read.sha256 === stored.sha256) return true
  if (read.author !== stored.author) return false
  return read.content === stored.content
    ? stored.sent || !read.sent
    : read.author !== undefined && read.sent === stored.sent
}

/** Reads the stored mails with a Message-ID. */
function copyReader(
  db: DatabaseSync,
  mailboxId: string
): (messageId: string) => Copy[] {
  const mails = db.prepare(
    `SELECT d.sha256, d.source_ref, t.title, t.body, t.occurred_at, f.vouched_author,
       EXISTS (SELECT 1 FROM mail_sent s WHERE s.sha256 = d.sha256) AS sent,
       EXISTS (SELECT 1 FROM mail_message_mailboxes m
         WHERE m.sha256 = d.sha256 AND m.mailbox_id = ?) AS here
     FROM document_text t JOIN documents d ON d.sha256 = t.sha256
     LEFT JOIN mail_message_facts f ON f.sha256 = d.sha256
     WHERE t.message_id = ? AND d.source = ?`
  )
  const attachments = db.prepare(
    `SELECT t.title, t.body, d.mime FROM document_text t JOIN documents d ON d.sha256 = t.sha256
     WHERE t.attachment_of = ? AND d.source = ?`
  )
  const mailbox = mailboxId.trim().toLowerCase()
  const text = (value: unknown): string =>
    typeof value === "string" ? value : ""
  return (messageId) =>
    mails.all(mailbox, messageId, CONNECTOR).map((row) => {
      const digest = String(row["sha256"])
      const sourceRef = String(row["source_ref"])
      const author = text(row["vouched_author"])
      const date = text(row["occurred_at"])
      return {
        sha256: digest,
        sourceRef,
        here: row["here"] === 1,
        sent: row["sent"] === 1,
        ...(author === "" ? {} : { author }),
        content: contentOf(
          {
            title: text(row["title"]),
            body: text(row["body"]),
            date: date === "" ? null : date,
          },
          storedAddresses(db, digest),
          attachments.all(sourceRef, CONNECTOR).map((file) => ({
            title: text(file["title"]),
            mime: String(file["mime"]),
            body: text(file["body"]),
          }))
        ),
      }
    })
}

/** One mail as it was read, before it is known whether it is stored already. */
interface ReadMail {
  raw: Uint8Array
  parsed: ParsedMessage
  copy: Copy
}

async function readMail(
  raw: Uint8Array,
  folder: string,
  fallbackRef: string
): Promise<ReadMail> {
  const parsed = await parseMessage(raw)
  const author = vouchedAuthor(parsed, "proton")
  return {
    raw,
    parsed,
    copy: {
      sha256: sha256(raw),
      // The Message-ID is the stable identity; a UID is only unique within one UIDVALIDITY epoch.
      sourceRef: parsed.messageId ?? fallbackRef,
      here: true,
      sent: folder === PROTON_SENT_FOLDER,
      ...(author === undefined ? {} : { author }),
      content: contentOf(
        {
          title: parsed.subject,
          body: parsed.text,
          date: parsed.date ?? null,
        },
        extractAddresses(parsed),
        parsed.attachments.map((file) => ({
          title: file.filename,
          mime: file.mime,
          body: attachmentText(file) ?? "",
        }))
      ),
    },
  }
}

/** The documents of a mail, stored under `sourceRef`. */
async function toDocuments(
  { raw, parsed, copy }: ReadMail,
  sourceRef: string,
  entityId: string,
  mailboxId: string,
  knownDomains: ReadonlySet<string>,
  parser: Parser | undefined
): Promise<IndexedDocument[]> {
  // The owner's own mail is not checked: a reply quoting a phishing mail would be flagged as one.
  const mailSignals = copy.sent
    ? []
    : computeMailSignals(parsed, { knownDomains })
  const thread = parsed.references[0] ?? parsed.inReplyTo ?? copy.sourceRef
  const message: IndexedDocument = {
    sha256: copy.sha256,
    source: CONNECTOR,
    sourceRef,
    mime: "message/rfc822",
    entityId,
    body: parsed.text,
    title: parsed.subject,
    ...(parsed.date === undefined ? {} : { occurredAt: parsed.date }),
    headers: {
      ...(parsed.messageId === undefined
        ? {}
        : { messageId: parsed.messageId }),
      ...(parsed.inReplyTo === undefined
        ? {}
        : { inReplyTo: parsed.inReplyTo }),
      references: parsed.references,
      threadId: thread,
    },
    names: [
      ...parsed.from.map((a) => ({
        role: "from" as const,
        name: a.name ?? a.address,
      })),
      ...parsed.to.map((a) => ({
        role: "to" as const,
        name: a.name ?? a.address,
      })),
      ...parsed.cc.map((a) => ({
        role: "cc" as const,
        name: a.name ?? a.address,
      })),
    ],
    addresses: extractAddresses(parsed),
    mailboxId,
    ...(mailSignals.length === 0 ? {} : { mailSignals }),
    mailFacts: {
      listUnsubscribe: parsed.listUnsubscribe,
      ...(parsed.autoSubmitted === undefined
        ? {}
        : { autoSubmitted: parsed.autoSubmitted }),
      ...(parsed.precedence === undefined
        ? {}
        : { precedence: parsed.precedence }),
      ...(copy.author === undefined ? {} : { vouchedAuthor: copy.author }),
    },
    content: raw,
  }
  // One document per attachment, keyed off the message's hash so the same file attached to two
  // different messages stays reachable from both. A PDF's text and pages come from the sandboxed
  // parser; when it is absent or the parse fails, the attachment is recorded with no text and the
  // message is still indexed. Other non-text attachments are recorded with no text.
  const attachments: IndexedDocument[] = []
  for (const [index, attachment] of parsed.attachments.entries()) {
    const pdf =
      parser !== undefined && isPdfMime(attachment.mime)
        ? await pdfAttachmentText(parser, attachment)
        : null
    attachments.push({
      sha256: sha256(`${copy.sha256}:${index}`),
      source: CONNECTOR,
      sourceRef: `${sourceRef}#${index}`,
      mime: attachment.mime,
      entityId,
      title: attachment.filename,
      body:
        pdf?.text ??
        (isTextMime(attachment.mime) ? (attachmentText(attachment) ?? "") : ""),
      ...(pdf === null ? {} : { pages: pdf.pages }),
      headers: { attachmentOf: sourceRef },
    })
  }
  return [message, ...attachments]
}

/**
 * Brings one folder up to date in bounded UID batches. The cursor (last UID processed) and the
 * batch's documents commit together, so a sync stopped anywhere resumes from the stored cursor.
 * Dedupe is by content hash (the index) and by Message-ID (here), so a message that appears in two
 * folders, or again after a UIDVALIDITY reset, is stored once. Another mail with the same Message-ID
 * is stored too (`sharedRef`).
 *
 * Every document is stored with the account's entity (its assignment, else the default entity).
 * With neither, it throws EntityRequiredError before reading the folder: nothing is stored and the
 * cursor stays where it was.
 */
export async function syncFolder(
  db: DatabaseSync,
  source: ProtonMailSource,
  folder: string,
  batchSize: number,
  account: IngestAccount,
  options: SyncOptions = {}
): Promise<FolderSyncResult> {
  const entityId = await ingestEntityId(CONNECTOR, account)
  const state = await callSource(() => source.folderState(folder))
  const stored = getCursor(db, CONNECTOR, folder)
  const resynced =
    stored?.uidvalidity !== undefined &&
    stored.uidvalidity !== state.uidValidity
  if (resynced) {
    // The server renumbered the folder: the old UID cursor means nothing. Start again from UID 1.
    await writeQueueFor(db).run(() => {
      db.prepare("DELETE FROM cursors WHERE connector = ? AND stream = ?").run(
        CONNECTOR,
        folder
      )
    })
  }
  let covered = resynced || stored === null ? 0 : Number(stored.cursor)
  const storedCopies = copyReader(db, account.accountRef)
  // A message with a PDF attachment that has no text was indexed before PDF parsing: it has no
  // pages, or pages stored by an earlier reparse that could not fill the body. Pages that are all
  // empty give a reparse nothing to fill.
  const legacyPdf = db.prepare(
    `SELECT 1 FROM documents d JOIN document_text t ON t.sha256 = d.sha256
     WHERE d.source = ? AND t.attachment_of = ? AND d.mime = 'application/pdf' AND t.body = ''
       AND (
         NOT EXISTS (SELECT 1 FROM document_pages p WHERE p.sha256 = d.sha256)
         OR EXISTS (SELECT 1 FROM document_pages p WHERE p.sha256 = d.sha256 AND p.text <> '')
       )
     LIMIT 1`
  )
  // Only a folder read from its first UID is a full sync; an incremental run never reads old mail.
  let reparseBudget =
    options.parser !== undefined && covered === 0
      ? (options.reparseLimit ?? REPARSE_LIMIT)
      : 0
  let inserted = 0
  let skipped = 0
  while (covered + 1 < state.uidNext) {
    const from = covered + 1
    const page = await callSource(() =>
      source.fetchRaw(folder, from, batchSize)
    )
    const fetched = page.messages.filter((m) => m.uid >= from)
    const skippedUids = page.skipped.filter((uid) => uid >= from)
    if (fetched.length === 0 && skippedUids.length === 0) {
      covered = state.uidNext - 1
      break
    }
    /** The mails of this batch, which are not stored yet, by their Message-ID. */
    const taken = new Map<string, Copy[]>()
    const documents: IndexedDocument[] = []
    const read: string[] = []
    let duplicates = 0
    const knownDomains = correspondentDomains(db)
    for (const message of fetched) {
      const mail = await readMail(
        message.raw,
        folder,
        `proton:${folder}:${state.uidValidity}:${message.uid}`
      )
      const { copy, parsed } = mail
      const id = parsed.messageId
      read.push(copy.sha256)
      const batch = id === undefined ? [] : (taken.get(id) ?? [])
      const stored = id === undefined ? [] : storedCopies(id)
      const known = stored.filter(({ here }) => here)
      const itself = stored.find(({ sha256: digest }) => digest === copy.sha256)
      const sourceRef =
        itself?.sourceRef ??
        (known.length + batch.length === 0
          ? copy.sourceRef
          : sharedRef(copy.sourceRef, copy.sha256))
      if ([...batch, ...known].some((other) => sameMail(copy, other))) {
        // The index keeps a message that is read again and its attachments as stored, adds the
        // pages, and fills a PDF's empty body once.
        const reparse =
          reparseBudget > 0 &&
          itself !== undefined &&
          batch.length === 0 &&
          legacyPdf.get(CONNECTOR, sourceRef) !== undefined
        if (!reparse) {
          duplicates++
          continue
        }
        reparseBudget--
      }
      if (id !== undefined) taken.set(id, [...batch, { ...copy, sourceRef }])
      documents.push(
        ...(await toDocuments(
          mail,
          sourceRef,
          entityId,
          account.accountRef,
          knownDomains,
          options.parser
        ))
      )
    }
    for (const uid of skippedUids)
      documents.push(skippedDocument(folder, state.uidValidity, uid, entityId))
    const last = Math.max(
      fetched[fetched.length - 1]?.uid ?? from - 1,
      skippedUids[skippedUids.length - 1] ?? from - 1
    )
    const result = await writeQueueFor(db).run(() =>
      ingestBatch(db, {
        connector: CONNECTOR,
        stream: folder,
        documents,
        nextCursor: String(last),
        uidvalidity: state.uidValidity,
        ...(folder === PROTON_SENT_FOLDER
          ? {
              beforeCommit: () => {
                recordSentSenders(db, CONNECTOR, documents)
                recordSentMail(db, read)
              },
            }
          : {}),
      })
    )
    if (
      result.inserted > 0 ||
      result.pagesStored > 0 ||
      result.bodiesFilled > 0
    )
      options.onIngested?.(documents)
    inserted += result.inserted
    skipped += result.skipped + duplicates + skippedUids.length
    covered = last
  }
  // Records the position reached with an empty tail, and the UIDVALIDITY of a folder with no
  // mail, so a later change is detected.
  if (stored === null || resynced || covered !== Number(stored.cursor)) {
    await writeQueueFor(db).run(() =>
      ingestBatch(db, {
        connector: CONNECTOR,
        stream: folder,
        documents: [],
        nextCursor: String(covered),
        uidvalidity: state.uidValidity,
      })
    )
  }
  return { folder, inserted, skipped, resynced }
}

/**
 * Syncs every configured folder in order. The first typed failure (`auth_failed`,
 * `handshake_failed`, `busy`, gate unavailable) stops the run: the same bad credentials are not retried per
 * folder or in a loop. Health (#24) decides when to try again.
 *
 * Afterwards it reads which mail is unread and still in the inbox (#1424); that read failing does
 * not fail the sync.
 */
export async function syncProton(
  db: DatabaseSync,
  source: ProtonMailSource,
  config: ProtonConfig,
  entities: IngestEntities,
  options: SyncOptions = {}
): Promise<FolderSyncResult[]> {
  const account: IngestAccount = { accountRef: config.username, entities }
  const results: FolderSyncResult[] = []
  for (const folder of config.folders) {
    results.push(
      await syncFolder(db, source, folder, config.batchSize, account, options)
    )
    // A folder that returns has been read through to its last UID.
    if (folder === PROTON_SENT_FOLDER)
      await writeQueueFor(db).run(() => markSentComplete(db, CONNECTOR))
  }
  await refreshInboxState(db, CONNECTOR, account.accountRef, (now) =>
    readProtonInboxState(db, source, now)
  )
  return results
}

/** Runs Proton's existing UID cursor-safe sync only while the gate says the connector may be tried. */
export async function syncProtonWithHealth(
  gate: ConnectorHealthReader,
  db: DatabaseSync,
  source: ProtonMailSource,
  config: ProtonConfig,
  entities: IngestEntities,
  options: SyncOptions = {}
) {
  return healthAwareSyncRunner(gate)(CONNECTOR_NAME, () =>
    syncProton(db, source, config, entities, options)
  )
}
