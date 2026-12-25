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
import { pdfAttachmentText } from "../mail/pdf-text"
import type { Parser } from "../../parsers/index"
import { extractAddresses } from "../reply-target"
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
import { recordedSync, syncBehind, syncOff } from "../sync-runs"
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

async function toDocuments(
  raw: Uint8Array,
  folder: string,
  uidValidity: string,
  uid: number,
  entityId: string,
  mailboxId: string,
  knownDomains: ReadonlySet<string>,
  parserFor: (messageId: string | undefined) => Parser | undefined
): Promise<IndexedDocument[]> {
  const parsed = await parseMessage(raw)
  // Chosen once the Message-ID is known, so a message the sync skips never costs a PDF parse.
  const parser = parserFor(parsed.messageId)
  // The owner's own mail is not checked: a reply quoting a phishing mail would be flagged as one.
  const mailSignals =
    folder === PROTON_SENT_FOLDER
      ? []
      : computeMailSignals(parsed, { knownDomains })
  const contentHash = sha256(raw)
  // The Message-ID is the stable identity; a UID is only unique within one UIDVALIDITY epoch.
  const key = parsed.messageId ?? `proton:${folder}:${uidValidity}:${uid}`
  const thread = parsed.references[0] ?? parsed.inReplyTo ?? key
  const message: IndexedDocument = {
    sha256: contentHash,
    source: CONNECTOR,
    sourceRef: key,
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
      sha256: sha256(`${contentHash}:${index}`),
      source: CONNECTOR,
      sourceRef: `${key}#${index}`,
      mime: attachment.mime,
      entityId,
      title: attachment.filename,
      body:
        pdf?.text ??
        (isTextMime(attachment.mime) ? (attachmentText(attachment) ?? "") : ""),
      ...(pdf === null ? {} : { pages: pdf.pages }),
      headers: { attachmentOf: key },
    })
  }
  return [message, ...attachments]
}

/**
 * Brings one folder up to date in bounded UID batches. The cursor (last UID processed) and the
 * batch's documents commit together, so a sync stopped anywhere resumes from the stored cursor.
 * Dedupe is by content hash (the index) and by Message-ID (here), so a message that appears in two
 * folders, or again after a UIDVALIDITY reset, is stored once.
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
  if (resynced || stored === null) await syncBehind(db, CONNECTOR_NAME)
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
  const known = db.prepare(
    `SELECT 1 FROM document_text t JOIN documents d ON d.sha256 = t.sha256
     JOIN mail_message_mailboxes m ON m.sha256 = d.sha256
     WHERE t.message_id = ? AND d.source = ? AND m.mailbox_id = ? LIMIT 1`
  )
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
    const seen = new Set<string>()
    const documents: IndexedDocument[] = []
    const read: string[] = []
    let duplicates = 0
    const knownDomains = correspondentDomains(db)
    for (const message of fetched) {
      const decision: { action: "new" | "reparse" | "skip" } = { action: "new" }
      const docs = await toDocuments(
        message.raw,
        folder,
        state.uidValidity,
        message.uid,
        entityId,
        account.accountRef,
        knownDomains,
        (id) => {
          if (id === undefined) return options.parser
          if (seen.has(id)) decision.action = "skip"
          else if (
            known.get(
              id,
              CONNECTOR,
              account.accountRef.trim().toLowerCase()
            ) !== undefined
          )
            decision.action =
              reparseBudget > 0 && legacyPdf.get(CONNECTOR, id) !== undefined
                ? "reparse"
                : "skip"
          return decision.action === "skip" ? undefined : options.parser
        }
      )
      read.push(...docs.slice(0, 1).map((doc) => doc.sha256))
      if (decision.action === "skip") {
        duplicates++
        continue
      }
      // The index keeps a reparsed message and its attachments as stored, adds the pages, and fills
      // a PDF's empty body once.
      if (decision.action === "reparse") reparseBudget--
      const id = docs[0]?.headers?.messageId
      if (id !== undefined) seen.add(id)
      documents.push(...docs)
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
    readProtonInboxState(source, now)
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
  return healthAwareSyncRunner(gate)(
    CONNECTOR_NAME,
    () =>
      recordedSync(db, CONNECTOR_NAME, () =>
        syncProton(db, source, config, entities, options)
      ),
    () => syncOff(db, CONNECTOR_NAME)
  )
}
