import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { checkStoredMail, getCursor, ingestBatch } from "../../index/index"
import type { IndexedDocument } from "../../index/index"
import { ingestEntityId } from "../ingest-entity"
import { writeQueueFor } from "../../db/write-queue"
import type { IngestAccount, IngestEntities } from "../ingest-entity"
import type { ProtonConfig } from "./config"
import { CONNECTOR_NAME } from "./manifest"
import { isPdfMime, readMessage, attachmentText } from "../mail/parse"
import type { ParsedMessage, ReadMessage } from "../mail/parse"
import { pdfAttachmentText } from "../mail/pdf-text"
import type { Parser } from "../../parsers/index"
import { sharedRef } from "../mail/source-ref"
import { extractAddresses } from "../reply-target"
import { senderVouched } from "../mail/auth-results"
import { correspondentDomains } from "../mail/correspondents"
import { computeMailSignals } from "../mail/phishing"
import {
  PROTON_SENT_FOLDER,
  markSentComplete,
  recordSentMail,
  recordSentSenders,
} from "../mail/sent"
import { refreshInboxState } from "../mail/inbox-state"
import { answerOf, noteParser, unreadTurn } from "../mail/unread"
import type { Place } from "../mail/unread"
import { readProtonInboxState, sourceRef } from "./inbox-state"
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

const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex")

/** Stands in for a message too large for Bridge to hand over: its text was never read. */
export const PROTON_SKIPPED_MIME = "application/x-eido-proton-skipped"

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
    mime: PROTON_SKIPPED_MIME,
    entityId,
    title: "Oversized Proton message",
    body: "This message exceeds the Proton Bridge 25 MiB size limit and was not indexed.",
  }
}

/** What tells a stored mail from another one with its Message-ID. */
interface Copy {
  sha256: string
  /** Read from the owner's sent folder. */
  sent: boolean
  /** Their address, when Proton's own check shows that the mail is from it. */
  author?: string
  /** Undefined for a mail stored before it was kept, which is known by its words instead. */
  content?: string
  words: string
}

/** What the index holds of any mail, however long ago it was stored. */
const wordsOf = (title: unknown, body: unknown, date: unknown): string =>
  sha256(JSON.stringify([title ?? null, body ?? null, date ?? null]))

/**
 * A hash of what a mail says, its HTML and the bytes of its files among it. Proton Bridge gives a
 * mail the same bytes in each of its folders, but writes other headers and encodings around them
 * after it was set up again or updated, so those are left out.
 */
const contentOf = (mail: ParsedMessage): string =>
  sha256(
    JSON.stringify([
      mail.subject,
      mail.date ?? null,
      [mail.from, mail.replyTo, mail.to, mail.cc, mail.bcc],
      mail.text,
      mail.html ?? null,
      mail.attachments.map(({ filename, mime, content }) => [
        filename,
        mime,
        sha256(content),
      ]),
    ])
  )

/**
 * Whether a mail that was read is the one that is stored. Anyone can put the Message-ID of another
 * mail on theirs, so it takes the same author that a host vouched for, or the same content. Only
 * what lies in the sent folder is the owner's: a copy from elsewhere never stands for it.
 */
function sameMail(read: Copy, stored: Copy): boolean {
  if (read.sha256 === stored.sha256) return true
  if (stored.content === undefined && read.words === stored.words)
    return stored.sent || !read.sent
  if (read.author !== stored.author) return false
  return read.content === stored.content
    ? stored.sent || !read.sent
    : read.author !== undefined && read.sent === stored.sent
}

/** Reads the mails with a Message-ID that are stored from a mailbox. */
function copyReader(
  db: DatabaseSync,
  mailboxId: string
): (messageId: string) => Copy[] {
  const mails = db.prepare(
    `SELECT d.sha256, t.title, t.body, t.occurred_at, f.content_hash,
       (SELECT a.address FROM mail_checks c JOIN mail_addresses a ON a.sha256 = c.sha256
         WHERE c.sha256 = d.sha256 AND c.vouched = 1 AND a.role = 'from' LIMIT 1) AS author,
       EXISTS (SELECT 1 FROM mail_sent s WHERE s.sha256 = d.sha256) AS sent
     FROM document_text t JOIN documents d ON d.sha256 = t.sha256
     JOIN mail_message_mailboxes m ON m.sha256 = d.sha256 AND m.mailbox_id = ?
     LEFT JOIN mail_message_facts f ON f.sha256 = d.sha256
     WHERE t.message_id = ? AND d.source = ?`
  )
  const mailbox = mailboxId.trim().toLowerCase()
  return (messageId) =>
    mails.all(mailbox, messageId, CONNECTOR).map((row) => {
      const author = row["author"]
      const content = row["content_hash"]
      return {
        sha256: String(row["sha256"]),
        sent: row["sent"] === 1,
        words: wordsOf(row["title"], row["body"], row["occurred_at"]),
        ...(typeof author === "string" ? { author } : {}),
        ...(typeof content === "string" ? { content } : {}),
      }
    })
}

/** A Message-ID that no attachment and no `sharedRef` can look like. */
const PLAIN_ID = /^<[^<>\s]+>$/

/** Reads which references Proton documents have, those of every mailbox and of attachments too. */
function refReader(db: DatabaseSync) {
  const own = db.prepare(
    "SELECT source_ref FROM documents WHERE sha256 = ? AND source = ?"
  )
  // Itself, or as an attachment: "$" comes right after "#", and only a number follows that.
  const taken = db.prepare(
    `SELECT 1 FROM documents WHERE source_ref >= ?1 AND source_ref < ?1 || '$'
     AND substr(source_ref, length(?1) + 2) NOT GLOB '*[^0-9]*' AND source = ?2 LIMIT 1`
  )
  return {
    /** What a mail is stored under already. */
    stored: (digest: string): string | undefined => {
      const ref = own.get(digest, CONNECTOR)?.["source_ref"]
      return typeof ref === "string" ? ref : undefined
    },
    isFree: (ref: string): boolean => taken.get(ref, CONNECTOR) === undefined,
  }
}

/** One mail as it was read, before it is known whether it is stored already. */
interface ReadMail extends ReadMessage {
  raw: Uint8Array
  copy: Copy & { content: string }
  /** What it is stored under when it can have that for itself. */
  ref: string
}

async function readMail(
  raw: Uint8Array,
  folder: string,
  fallbackRef: string
): Promise<ReadMail> {
  const { parsed, mime } = await readMessage(raw)
  const digest = sha256(raw)
  const whole = mime === "message/rfc822"
  // Headers alone may be cut before the one that says otherwise.
  const author =
    whole && senderVouched(parsed, "proton")
      ? parsed.from[0]?.address
      : undefined
  return {
    raw,
    parsed,
    mime,
    // The Message-ID is the stable identity; a UID is only unique within one UIDVALIDITY epoch.
    ref: parsed.messageId ?? fallbackRef,
    copy: {
      sha256: digest,
      sent: folder === PROTON_SENT_FOLDER,
      ...(author === undefined ? {} : { author }),
      // One that could not be read has nothing to compare but its bytes.
      content: whole ? contentOf(parsed) : digest,
      words: whole ? wordsOf(parsed.subject, parsed.text, parsed.date) : digest,
    },
  }
}

/** The document of a mail, stored under `sourceRef`, without those of its attachments. */
function mailDocument(
  { raw, parsed, mime, copy }: Omit<ReadMail, "ref">,
  sourceRef: string,
  entityId: string,
  mailboxId: string,
  knownDomains: ReadonlySet<string>
): IndexedDocument {
  // The owner's own mail is not checked: a reply quoting a phishing mail would be flagged as one.
  const mailSignals = copy.sent
    ? []
    : computeMailSignals(parsed, { knownDomains })
  const thread =
    parsed.references[0] ?? parsed.inReplyTo ?? parsed.messageId ?? sourceRef
  return {
    sha256: copy.sha256,
    source: CONNECTOR,
    sourceRef,
    mime,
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
    senderVouched: copy.author !== undefined,
    mailFacts: {
      listUnsubscribe: parsed.listUnsubscribe,
      hiddenText: parsed.hiddenText,
      ...(parsed.autoSubmitted === undefined
        ? {}
        : { autoSubmitted: parsed.autoSubmitted }),
      ...(parsed.precedence === undefined
        ? {}
        : { precedence: parsed.precedence }),
      contentHash: copy.content,
    },
    content: raw,
  }
}

/** The documents of what is attached to a mail that is stored under `sourceRef`. */
async function attachmentDocuments(
  { parsed, copy }: Pick<ReadMail, "parsed" | "copy">,
  sourceRef: string,
  entityId: string,
  parser: Parser | undefined
): Promise<IndexedDocument[]> {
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
      body: pdf?.text ?? (await attachmentText(attachment)) ?? "",
      ...(pdf === null ? {} : { pages: pdf.pages }),
      headers: { attachmentOf: sourceRef },
    })
  }
  return attachments
}

/**
 * Brings one folder up to date in bounded UID batches. The cursor (last UID processed) and the
 * batch's documents commit together, so a sync stopped anywhere resumes from the stored cursor.
 * Dedupe is by content hash (the index) and by Message-ID (here), so a message that appears in two
 * folders, or again after a UIDVALIDITY reset, is stored once. Another mail with the same Message-ID
 * is stored too (`sharedRef`), and no mail has the reference of another one or of its attachment.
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
  const storedCopies = copyReader(db, account.accountRef)
  const refs = refReader(db)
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
    const read: IndexedDocument[] = []
    let duplicates = 0
    const knownDomains = correspondentDomains(db, CONNECTOR)
    for (const message of fetched) {
      const mail = await readMail(
        message.raw,
        folder,
        `proton:${folder}:${state.uidValidity}:${message.uid}`
      )
      const { copy, ref } = mail
      const id = mail.parsed.messageId
      const batch = id === undefined ? [] : (taken.get(id) ?? [])
      const known = id === undefined ? [] : storedCopies(id)
      const storedRef = refs.stored(copy.sha256)
      const alone =
        batch.length === 0 &&
        (id === undefined || PLAIN_ID.test(id)) &&
        refs.isFree(ref)
      const sourceRef = storedRef ?? (alone ? ref : sharedRef(ref, copy.sha256))
      const document = mailDocument(
        mail,
        sourceRef,
        entityId,
        account.accountRef,
        knownDomains
      )
      read.push(document)
      if ([...batch, ...known].some((other) => sameMail(copy, other))) {
        // The index keeps a message that is read again and its attachments as stored, adds the
        // pages, and fills a PDF's empty body once.
        const reparse =
          reparseBudget > 0 &&
          storedRef !== undefined &&
          batch.length === 0 &&
          legacyPdf.get(CONNECTOR, sourceRef) !== undefined
        if (!reparse) {
          duplicates++
          continue
        }
        reparseBudget--
      }
      if (id !== undefined) taken.set(id, [...batch, copy])
      documents.push(
        document,
        ...(await attachmentDocuments(
          mail,
          sourceRef,
          entityId,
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
        beforeCommit: () => {
          checkStoredMail(db, read)
          if (folder !== PROTON_SENT_FOLDER) return
          recordSentSenders(db, CONNECTOR, documents)
          recordSentMail(
            db,
            read.map((doc) => doc.sha256)
          )
        },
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

/** Entries are who and where, with no content, so a page of them is large. */
const ENTRIES = 500
/** Most pages of entries one sync goes through to find mail that is to be read again. */
const PAGES_PER_SYNC = 10
/** Most messages it fetches for that: anyone can put the Message-ID of another mail on theirs. */
const FETCHES_PER_SYNC = 50

/**
 * Reads mail again that an earlier parser could not read (`mail/unread.ts`). The index does not
 * keep where a mail lies, so the synced folders are gone through, some pages in each sync. A mail is
 * the stored one when it has the same bytes.
 */
async function readUnread(
  db: DatabaseSync,
  source: ProtonMailSource,
  folders: readonly string[],
  accountRef: string,
  { parser, onIngested }: SyncOptions
): Promise<void> {
  const turn = await unreadTurn(db, { source: CONNECTOR, accountRef })
  if (turn === undefined) return
  const knownDomains = correspondentDomains(db, CONNECTOR)
  let wanted = turn.wanted()
  const left = turn.at()
  let at =
    left !== undefined && folders.includes(left.folder) ? left : undefined
  let fetches = 0
  for (let pages = 0; pages < PAGES_PER_SYNC; pages++) {
    const place: Place = at ?? { folder: folders[0] ?? "", from: 1 }
    const { folder, from } = place
    const listed = await answerOf(() =>
      source.listEntries(folder, from, ENTRIES)
    )
    if (listed === undefined) return
    const { uidValidity, entries, next } = listed.value
    if (place.uidValidity !== undefined && place.uidValidity !== uidValidity) {
      // The server renumbered the folder: the UID to go on from means nothing.
      at = { folder, from: 1 }
      await turn.goOnAt(at)
      continue
    }
    for (const { uid, messageId } of entries) {
      const id = messageId === null ? null : await sourceRef(messageId)
      const unnamed = `proton:${folder}:${uidValidity}:${String(uid)}`
      const named = wanted.filter((mail) =>
        mail.messageId === null
          ? mail.sourceRef === unnamed
          : mail.messageId === id
      )
      if (named.length === 0) continue
      if (fetches === FETCHES_PER_SYNC) {
        await turn.goOnAt({ folder, uidValidity, from: uid })
        return
      }
      fetches++
      const page = await answerOf(() => source.fetchRaw(folder, uid, 1))
      if (page === undefined) return
      const raw = page.value.messages.find((one) => one.uid === uid)?.raw
      if (raw === undefined) continue
      const digest = sha256(raw)
      const mail = named.find((one) => one.sha256 === digest)
      if (mail === undefined) continue
      // Put together as a sync does it. It keeps the reference it is stored under, and they get the
      // entity that the mail is stored with.
      const again = await readMail(raw, folder, unnamed)
      const documents = [
        mailDocument(again, again.ref, "", accountRef, knownDomains),
        ...(await attachmentDocuments(again, again.ref, "", parser)),
      ]
      if (await turn.settle(mail, documents)) onIngested?.(documents)
      wanted = turn.wanted()
    }
    const following = folders[folders.indexOf(folder) + 1]
    if (wanted.length === 0 || (next === null && following === undefined)) {
      await turn.finish()
      return
    }
    at =
      next === null
        ? { folder: following ?? "", from: 1 }
        : { folder, uidValidity, from: next }
    await turn.goOnAt(at)
  }
}

/**
 * Syncs every configured folder in order. The first typed failure (`auth_failed`,
 * `handshake_failed`, `busy`, gate unavailable) stops the run: the same bad credentials are not retried per
 * folder or in a loop. Health (#24) decides when to try again.
 *
 * Afterwards it reads mail again that an earlier parser could not read, and then which mail is unread
 * and still in the inbox (#1424); that read failing does not fail the sync.
 */
export async function syncProton(
  db: DatabaseSync,
  source: ProtonMailSource,
  config: ProtonConfig,
  entities: IngestEntities,
  options: SyncOptions = {}
): Promise<FolderSyncResult[]> {
  const account: IngestAccount = { accountRef: config.username, entities }
  await noteParser(db, { source: CONNECTOR, accountRef: account.accountRef })
  const results: FolderSyncResult[] = []
  for (const folder of config.folders) {
    results.push(
      await syncFolder(db, source, folder, config.batchSize, account, options)
    )
    // A folder that returns has been read through to its last UID.
    if (folder === PROTON_SENT_FOLDER)
      await writeQueueFor(db).run(() => markSentComplete(db, CONNECTOR))
  }
  await readUnread(db, source, config.folders, account.accountRef, options)
  await refreshInboxState(db, CONNECTOR, account.accountRef, (now) =>
    readProtonInboxState(db, source, account.accountRef, now)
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
