import type { DatabaseSync } from "node:sqlite"
import { indexGmailMessages } from "../connectors/gmail/sync"
import type { GmailClient } from "../connectors/gmail/client"
import { GmailError } from "../connectors/gmail/errors"
import { GMAIL_CONNECTOR, GMAIL_SOURCE } from "../connectors/gmail/routes"
import type { IngestAccount } from "../connectors/ingest-entity"
import { BusyError } from "../connectors/proton/errors"
import { sourceRef } from "../connectors/proton/inbox-state"
import { CONNECTOR_NAME } from "../connectors/proton/manifest"
import { callSource } from "../connectors/proton/source"
import type { ProtonMailSource } from "../connectors/proton/source"
import { CONNECTOR as PROTON_SOURCE } from "../connectors/proton/sync"
import { parseAddress } from "../propose/draft-recipients"
import { isUsableName } from "./change"
import type { CatchUpAccount, InboxEntry, OwnMailboxes } from "./types"

// Reads a whole inbox, however old its mail is, and who the mail in the owner's own labels and
// folders is from. A read that does not reach the end throws: the groups must hold the whole inbox,
// so half of one is never stored.

const PAGE = 500
/** More pages than any inbox has: a source that never ends must not hold core forever. */
const MAX_PAGES = 1000
const MAX_MAILBOXES = 60
/** The newest messages looked at in each label or folder. */
const NEWEST = 500
/** Gmail says who a filed message is from one message at a time, so one read asks for so many. */
const MAX_SENDER_READS = 1000
const AT_ONCE = 4
const MAX_TRIES = 5
const FIRST_WAIT_MS = 2000

export type Sleep = (ms: number) => Promise<void>
const sleepFor: Sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref()
  })

/** Asks again, with longer waits, while the gate or Gmail says to slow down. */
async function patiently<T>(call: () => Promise<T>, sleep: Sleep): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await call()
    } catch (error) {
      const slowDown =
        error instanceof BusyError ||
        (error instanceof GmailError &&
          (error.status === 429 || error.status === 503))
      if (!slowDown || tries === MAX_TRIES) throw error
      await sleep(FIRST_WAIT_MS * 2 ** (tries - 1))
    }
  }
}

const INBOX = "INBOX"
const FOLDERS = "Folders/"
const LABELS = "Labels/"

/** Every message in the Proton inbox. The UIDs are of one UIDVALIDITY, or it is read again. */
async function readProton(
  source: ProtonMailSource,
  sleep: Sleep,
  onProgress: (read: number) => void,
  signal: AbortSignal
): ReturnType<CatchUpAccount["readInbox"]> {
  let entries: InboxEntry[] = []
  let uidValidity: string | null = null
  let from = 1
  for (let page = 0; page < MAX_PAGES; page++) {
    signal.throwIfAborted()
    const found = await patiently(
      () => callSource(() => source.listEntries(INBOX, from, PAGE)),
      sleep
    )
    if (uidValidity !== null && found.uidValidity !== uidValidity) {
      // Bridge numbered the inbox anew in between, so what was read names nothing any more.
      entries = []
      uidValidity = null
      from = 1
      continue
    }
    uidValidity = found.uidValidity
    for (const entry of found.entries) {
      if (entry.uid < from) throw new Error("the inbox was not listed in order")
      from = entry.uid + 1
      entries.push({
        seq: entry.uid,
        id: entry.id,
        ref:
          entry.messageId === null
            ? `proton:${INBOX}:${uidValidity}:${String(entry.uid)}`
            : await sourceRef(entry.messageId),
        threadId: null,
        sender: entry.from.trim().toLowerCase(),
        date: entry.date,
        unread: !entry.seen,
        starred: entry.starred,
      })
    }
    onProgress(entries.length)
    if (found.next === null) return { uidValidity, entries }
    from = Math.max(from, found.next)
  }
  throw new Error("the inbox list has no end")
}

async function protonMailboxes(
  source: ProtonMailSource,
  sleep: Sleep,
  signal: AbortSignal
): Promise<OwnMailboxes> {
  const names = (
    await patiently(() => callSource(() => source.listFolders()), sleep)
  )
    .flatMap((path): OwnMailboxes["names"] =>
      path.startsWith(FOLDERS)
        ? [{ kind: "folder", name: path.slice(FOLDERS.length) }]
        : path.startsWith(LABELS)
          ? [{ kind: "label", name: path.slice(LABELS.length) }]
          : []
    )
    .filter(({ name }) => isUsableName(name))
  const filed: OwnMailboxes["filed"] = []
  for (const { kind, name } of names.slice(0, MAX_MAILBOXES)) {
    signal.throwIfAborted()
    const folder = `${kind === "folder" ? FOLDERS : LABELS}${name}`
    const { uidNext } = await patiently(
      () => callSource(() => source.folderState(folder)),
      sleep
    )
    if (uidNext <= 1) continue
    const { entries } = await patiently(
      () =>
        callSource(() =>
          source.listEntries(folder, Math.max(1, uidNext - NEWEST), PAGE)
        ),
      sleep
    )
    for (const { id, from } of entries)
      if (id !== null && from !== "")
        filed.push({ kind, name, id, sender: from.trim().toLowerCase() })
  }
  return { names, filed }
}

export function protonCatchUpAccount(
  source: ProtonMailSource,
  username: string,
  sleep: Sleep = sleepFor
): CatchUpAccount {
  return {
    source: PROTON_SOURCE,
    id: username.trim().toLowerCase(),
    connector: CONNECTOR_NAME,
    readInbox: (onProgress, signal) =>
      readProton(source, sleep, onProgress, signal),
    readOwnMailboxes: (_known, signal) =>
      protonMailboxes(source, sleep, signal),
  }
}

type InboxClient = Pick<
  GmailClient,
  "searchMessages" | "listOwnLabels" | "getFrom" | "getMessage"
>

/** Every message with these labels, newest first. */
async function listGmail(
  client: InboxClient,
  labelIds: string[],
  sleep: Sleep,
  signal: AbortSignal,
  onProgress: (read: number) => void = () => undefined
): Promise<{ id: string; threadId: string | null }[]> {
  const found = new Map<string, string | null>()
  let pageToken: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    signal.throwIfAborted()
    const listed = await patiently(
      () =>
        client.searchMessages("", {
          limit: PAGE,
          labelIds,
          ...(pageToken === undefined ? {} : { pageToken }),
        }),
      sleep
    )
    // Mail that arrives while the pages are read moves the rest along, so an id can come twice.
    for (const { id, threadId } of listed.messages)
      found.set(id, threadId ?? null)
    onProgress(found.size)
    pageToken = listed.nextPageToken
    if (pageToken === undefined)
      return [...found].map(([id, threadId]) => ({ id, threadId }))
  }
  throw new Error("the inbox list has no end")
}

async function gmailMailboxes(
  db: DatabaseSync,
  client: InboxClient,
  mailbox: string,
  known: (id: string) => string | undefined,
  sleep: Sleep,
  signal: AbortSignal
): Promise<OwnMailboxes> {
  const labels = (await patiently(() => client.listOwnLabels(), sleep)).filter(
    ({ name }) => isUsableName(name)
  )
  const indexed = db.prepare(
    `SELECT a.address FROM documents d
     JOIN mail_message_mailboxes m ON m.sha256 = d.sha256 AND m.mailbox_id = ?
     JOIN mail_addresses a ON a.sha256 = d.sha256 AND a.role = 'from' AND a.position = 0
     WHERE d.source = '${GMAIL_SOURCE}' AND d.source_ref = ?`
  )
  const filed: OwnMailboxes["filed"] = []
  const unknown: { name: string; id: string }[] = []
  for (const { id: labelId, name } of labels.slice(0, MAX_MAILBOXES)) {
    signal.throwIfAborted()
    const { messages } = await patiently(
      () => client.searchMessages("", { limit: NEWEST, labelIds: [labelId] }),
      sleep
    )
    for (const { id } of messages) {
      const stored = indexed.get(mailbox, id)?.["address"]
      const sender =
        known(id) ??
        (typeof stored === "string" ? stored.trim().toLowerCase() : undefined)
      if (sender === undefined) unknown.push({ name, id })
      else filed.push({ kind: "label", name, id, sender })
    }
  }
  const asked = unknown.slice(0, MAX_SENDER_READS)
  for (let at = 0; at < asked.length; at += AT_ONCE) {
    signal.throwIfAborted()
    await Promise.all(
      asked.slice(at, at + AT_ONCE).map(async ({ name, id }) => {
        const from = await patiently(() => client.getFrom(id), sleep)
        const sender = from === undefined ? null : parseAddress(from)
        if (sender !== null) filed.push({ kind: "label", name, id, sender })
      })
    )
  }
  return {
    names: labels.map(({ name }) => ({ kind: "label", name })),
    filed,
  }
}

export function gmailCatchUpAccount(
  db: DatabaseSync,
  client: InboxClient,
  account: IngestAccount,
  options: { sleep?: Sleep; onIndexed?: () => void } = {}
): CatchUpAccount {
  const sleep = options.sleep ?? sleepFor
  const id = account.accountRef.trim().toLowerCase()
  return {
    source: GMAIL_SOURCE,
    id,
    connector: GMAIL_CONNECTOR,
    readInbox: async (onProgress, signal) => {
      const inbox = await listGmail(client, [INBOX], sleep, signal, onProgress)
      const [unread, starred] = await Promise.all(
        ["UNREAD", "STARRED"].map(async (label) => {
          const listed = await listGmail(client, [INBOX, label], sleep, signal)
          return new Set(listed.map((message) => message.id))
        })
      )
      return {
        uidValidity: null,
        entries: inbox.map((message, seq) => ({
          seq,
          id: message.id,
          ref: message.id,
          threadId: message.threadId,
          // Who sent it and when is in the index; Gmail's list does not say.
          sender: "",
          date: null,
          unread: unread?.has(message.id) === true,
          starred: starred?.has(message.id) === true,
        })),
      }
    },
    readOwnMailboxes: (known, signal) =>
      gmailMailboxes(db, client, id, known, sleep, signal),
    index: (refs, onProgress, signal) =>
      indexGmailMessages(
        db,
        { getMessage: (ref) => patiently(() => client.getMessage(ref), sleep) },
        refs,
        account,
        {
          signal,
          onProgress,
          ...(options.onIndexed === undefined
            ? {}
            : { onBatchCommitted: options.onIndexed }),
        }
      ),
  }
}
