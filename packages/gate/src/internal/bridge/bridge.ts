import { createHash } from "node:crypto"
import { Transform } from "node:stream"
import type { FetchMessageObject, ImapFlow } from "imapflow"
import { createTransport } from "nodemailer"
import type { SendMailOptions } from "nodemailer"
import type { Vault } from "../vault/vault"
import type { BridgeConfig } from "./config"
import { sendOutcomeUnknown } from "../mail-send"
import { mailSummary } from "../mail-summary"
import type { MailSummary } from "../mail-summary"
import { BridgeError, notOpened, smtpError, smtpRefused } from "./errors"
import { messageIdOf } from "./headers"
import { readRows } from "./rows"
import { createBridgeSessions, MAX_MESSAGE_BYTES, smtpOptions } from "./session"

export {
  BRIDGE_PASSWORD_KEY,
  imapOptions,
  MAX_MESSAGE_BYTES,
  smtpOptions,
} from "./session"

// The gate's Proton Bridge adapter (#195): IMAP through imapflow, SMTP through nodemailer, both
// to the configured loopback host and ports only. It exposes exactly the operations below:
// folder list, folder status, raw fetch, entries (who and where, no content), find and threadMoved
// (read-only searches), append and move. Sorting an inbox is sorter.ts, over the same sessions.
// Nothing here can delete mail permanently: the lint rule in eslint.config.js bans the imapflow
// calls that can (messageDelete, expunge, mailboxDelete, and the CLOSE behind mailboxClose and
// mailboxRename), and move refuses a server without MOVE, where imapflow would fall back to
// flagging and expunging. Message bodies are never parsed: reads return raw bytes.

/** Raw bytes one page may carry in all. */
export const MAX_PAGE_BYTES = 32 * 1024 * 1024

/** Messages one flags read returns at most (the schema's cap). */
export const MAX_FLAG_MESSAGES = 2000
/** UIDs named in one FETCH, so a command line stays short. */
const FLAG_FETCH_BATCH = 250
/** A Message-ID longer than this is left out (the schema's cap). */
const MAX_MESSAGE_ID_LENGTH = 2000

/**
 * Mail reads (folder list, folder state, flags, entries, raw fetch) that may hold an IMAP session at once. A
 * page buffers up to 32 MiB of raw mail and about 43 MiB more as base64, so the gate runs one
 * read at a time and refuses the rest with `busy` (#219).
 */
export const DEFAULT_MAX_CONCURRENT_READS = 1

const DAY_MS = 86_400_000

export type FolderState = { uidValidity: string; uidNext: number }
export type RawPage = {
  messages: { uid: number; raw: Buffer }[]
  skipped: number[]
}
/** Newest first. `truncated` when the folder received more than MAX_FLAG_MESSAGES. */
export type FlagList = {
  messages: { messageId: string; seen: boolean }[]
  truncated: boolean
}
/** Who sent each message of a folder and where it is, in UID order. No subject and no body. */
export type EntryPage = {
  uidValidity: string
  entries: {
    uid: number
    id: string | null
    messageId: string | null
    from: string
    date: string | null
    seen: boolean
    starred: boolean
  }[]
  /** The UID to go on from; null at the end. */
  next: number | null
}
/** A message located in a folder, by UID within the folder's current UIDVALIDITY. */
export type MessageRef = { folder: string; uid: number }
export type Address = {
  name?: string | undefined
  address?: string | undefined
}
/** A message with its raw bytes and the envelope fields Bridge parsed for it (RFC 3501 ENVELOPE). */
export type FoundMessage = MessageRef & {
  raw: Buffer
  messageId: string | undefined
  references: string | undefined
  subject: string | undefined
  from: Address[]
  replyTo: Address[]
  to: Address[]
  cc: Address[]
}

export type OutgoingMail = Pick<
  SendMailOptions,
  | "to"
  | "cc"
  | "bcc"
  | "subject"
  | "text"
  | "inReplyTo"
  | "references"
  | "icalEvent"
> & {
  attachments?: { filename: string; content: Buffer; contentType: string }[]
}

export interface ProtonBridge {
  /** The assistant identity: the Bridge username, the From of everything sent. */
  readonly identity: string
  /** Selectable folder paths. */
  listFolders(): Promise<string[]>
  /** Undefined when there is no such folder. */
  folderState(folder: string): Promise<FolderState | undefined>
  /**
   * Raw messages with UID >= fromUid, ascending, at most `limit`, within MAX_PAGE_BYTES.
   * Undefined when there is no such folder.
   */
  fetchRaw(
    folder: string,
    fromUid: number,
    limit: number
  ): Promise<RawPage | undefined>
  /**
   * The Message-ID and read state of the messages received since `since` (its UTC day; IMAP
   * compares days only). A message with no Message-ID is named by core's fallback id. Undefined
   * when there is no such folder.
   */
  listFlags(folder: string, since: Date): Promise<FlagList | undefined>
  /** `limit` entries with UID >= fromUid, ascending. Undefined when there is no such folder. */
  listEntries(
    folder: string,
    fromUid: number,
    limit: number
  ): Promise<EntryPage | undefined>
  /**
   * Locates a message by its Message-ID, or by core's `proton:<folder>:<uidValidity>:<uid>` id. In
   * several folders it is one message when its bytes are the same; several messages with the id are
   * refused.
   */
  locate(messageId: string): Promise<MessageRef | undefined>
  /**
   * Fetches a message with this id. With `sha256` (hex of the raw bytes), only the message with
   * exactly those bytes is returned, so a second message carrying a copied Message-ID is never
   * taken for the approved one.
   */
  find(messageId: string, sha256?: string): Promise<FoundMessage | undefined>
  /**
   * Subject, sender and date of each message, by id: the one `locate` finds. Only envelopes are
   * read. A message that is not there is left out.
   */
  summaries(messageIds: readonly string[]): Promise<Map<string, MailSummary>>
  /**
   * Whether anyone wrote in the thread of this message after `since`: a message in the searched
   * folders or in Sent whose References or In-Reply-To names the thread's root, the message this
   * one answers, or this one. Drafts, Trash and Spam do not count. The message is found by its id
   * and bytes, as `find` does. False when it is gone: the send then says so itself.
   */
  threadMoved(messageId: string, sha256: string, since: Date): Promise<boolean>
  /** Appends a raw message to the Drafts folder with the \Draft flag. */
  appendDraft(raw: Buffer): Promise<{ folder: string; uid: number | null }>
  /** Finds one draft by Message-ID or core fallback id, confined to the Drafts folder. */
  locateDraft(draftId: string): Promise<MessageRef | undefined>
  /** Moves messages to the Trash folder with UID MOVE. */
  moveToTrash(refs: readonly MessageRef[]): Promise<{ moved: number }>
  /** Sends from the assistant identity (the Bridge username). */
  send(mail: OutgoingMail): Promise<{ messageId: string }>
}

/** Lowercase hex SHA-256 of a raw message, the form an intent approves it by. */
export const rawSha256 = (raw: Buffer) =>
  createHash("sha256").update(raw).digest("hex")

/** Splits core's fallback id; undefined for anything else. The folder may contain colons. */
export function parseFallbackId(
  messageId: string
): { folder: string; uidValidity: string; uid: number } | undefined {
  const match = /^proton:(.+):(\d{1,10}):(\d{1,10})$/.exec(messageId)
  if (match === null) return undefined
  const uid = Number(match[3])
  if (uid < 1) return undefined
  return { folder: match[1] ?? "", uidValidity: match[2] ?? "", uid }
}

const bare = (id: string) => id.trim().replace(/^<|>$/g, "")

function references(raw: Buffer): string | undefined {
  // Only the header block is read, for the References line a reply carries on.
  const end = raw.indexOf("\r\n\r\n")
  const head = raw.subarray(0, end === -1 ? raw.length : end).toString("latin1")
  const match = /^references:([^\r\n]*(?:\r\n[ \t][^\r\n]*)*)/im.exec(head)
  const value = match?.[1]?.replace(/\r\n[ \t]+/g, " ").trim()
  return value === undefined || value === "" ? undefined : value
}

type IdHeader = "message-id" | "references" | "in-reply-to"

/** The message ids a header of a raw message, or of a block of its headers, names, in order. */
function idsNamed(raw: Buffer, name: IdHeader): string[] {
  const end = raw.indexOf("\r\n\r\n")
  const head = raw.subarray(0, end === -1 ? raw.length : end).toString("latin1")
  const line = new RegExp(
    `^${name}[ \\t]*:([^\\r\\n]*(?:\\r?\\n[ \\t][^\\r\\n]*)*)`,
    "gim"
  )
  return [...head.matchAll(line)].flatMap(([, value = ""]) =>
    [...value.matchAll(/<([\x21-\x3b\x3d\x3f-\x7e]+)>/g)].flatMap(
      ([, id]) => id ?? []
    )
  )
}

/**
 * The place in the selected folder of the first message with UID >= fromUid, or one past the
 * last. UIDs rise with the place, so a page deep in a folder of thousands costs a few one-line
 * answers and not a list of every UID after it.
 */
async function placeOf(client: ImapFlow, fromUid: number, exists: number) {
  let low = 1
  let high = fromUid === 1 ? 1 : exists + 1
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    const [message] = await client.fetchAll(String(middle), { uid: true })
    if (message === undefined)
      throw new BridgeError("bridge_error", "Bridge sent no UID")
    if (message.uid < fromUid) low = middle + 1
    else high = middle
  }
  return low
}

export type BridgeOptions = {
  config: BridgeConfig
  vault: Vault
  /** Reads that may run at once; the rest fail with `busy`. Defaults to one. */
  maxConcurrentReads?: number
  /** Told at each connection whether Bridge still shows the pinned certificate. */
  onCertificate?: (trusted: boolean) => void
}

export function createProtonBridge({
  config,
  vault,
  maxConcurrentReads = DEFAULT_MAX_CONCURRENT_READS,
  onCertificate,
}: BridgeOptions): ProtonBridge {
  const { password, remember, withImap } = createBridgeSessions({
    config,
    vault,
    onCertificate,
  })
  let activeReads = 0

  /**
   * Runs a mail read, or refuses it at once with `busy` when the limit is reached: nothing is
   * queued, so waiting requests hold no memory, and core backs off instead of retrying in a loop.
   */
  async function reading<T>(work: () => Promise<T>): Promise<T> {
    // No await before the increment, so two callers cannot both pass the check.
    if (activeReads >= maxConcurrentReads) {
      throw new BridgeError("busy", "the gate is already reading mail")
    }
    activeReads += 1
    try {
      return await work()
    } finally {
      activeReads -= 1
    }
  }

  async function folders(client: ImapFlow) {
    const listed = await client.list()
    return listed.filter((entry) => !entry.flags.has("\\Noselect"))
  }

  async function special(client: ImapFlow, use: "\\Drafts" | "\\Trash") {
    const found = (await folders(client)).find(
      (entry) => entry.specialUse === use
    )
    if (found === undefined) {
      throw new BridgeError("not_found", `Bridge has no ${use.slice(1)} folder`)
    }
    return found.path
  }

  async function exists(client: ImapFlow, folder: string): Promise<boolean> {
    return (await folders(client)).some((entry) => entry.path === folder)
  }

  /** The UIDs among `uids` that exist in the selected folder. */
  async function present(
    client: ImapFlow,
    uids: readonly number[]
  ): Promise<number[]> {
    const fetched = await client.fetchAll(
      uids.join(","),
      { uid: true },
      {
        uid: true,
      }
    )
    const found = new Set(fetched.map((message) => message.uid))
    return uids.filter((uid) => found.has(uid))
  }

  /**
   * Every message with this id: the one a fallback id names, and each exact Message-ID match, which
   * can be written like a fallback id.
   */
  async function candidates(
    client: ImapFlow,
    messageId: string,
    searchFolders?: readonly string[]
  ): Promise<MessageRef[]> {
    const wanted = bare(messageId)
    const refs = await namedByFallback(client, messageId, searchFolders)
    for (const folder of searchFolders ?? config.searchFolders) {
      if (!(await exists(client, folder))) continue
      const lock = await client.getMailboxLock(folder, { readOnly: true })
      try {
        const uids = await client.search(
          { header: { "message-id": wanted } },
          { uid: true }
        )
        if (uids === false || uids === undefined || uids.length === 0) continue
        // HEADER search is a substring match: confirm the exact id from the envelope.
        const fetched = await client.fetchAll(
          uids.join(","),
          { uid: true, envelope: true },
          { uid: true }
        )
        refs.push(
          ...fetched
            .filter(
              (message) => bare(message.envelope?.messageId ?? "") === wanted
            )
            .map((message) => message.uid)
            .sort((a, b) => a - b)
            .map((uid) => ({ folder, uid }))
        )
      } finally {
        lock.release()
      }
    }
    return refs
  }

  /** The message a fallback id of core's names, while its folder still counts UIDs the same way. */
  async function namedByFallback(
    client: ImapFlow,
    messageId: string,
    searchFolders?: readonly string[]
  ): Promise<MessageRef[]> {
    const fallback = parseFallbackId(messageId)
    if (
      fallback === undefined ||
      searchFolders?.includes(fallback.folder) === false ||
      !(await exists(client, fallback.folder))
    )
      return []
    const { folder, uidValidity } = fallback
    const status = await client.status(folder, { uidValidity: true })
    if (String(status === false ? "" : status.uidValidity) !== uidValidity)
      return []
    const lock = await client.getMailboxLock(folder, { readOnly: true })
    try {
      const [uid] = await present(client, [fallback.uid])
      return uid === undefined ? [] : [{ folder, uid }]
    } finally {
      lock.release()
    }
  }

  async function sources(
    client: ImapFlow,
    folder: string,
    uids: readonly number[]
  ): Promise<FetchMessageObject[]> {
    if (uids.length === 0) return []
    return client.fetchAll(
      uids.join(","),
      { uid: true, source: true, envelope: true },
      { uid: true }
    )
  }

  /** A located message with its bytes, unless it is gone by now. */
  async function sourceAt(
    client: ImapFlow,
    { folder, uid }: MessageRef
  ): Promise<{ message: FetchMessageObject; raw: Buffer } | undefined> {
    const lock = await client.getMailboxLock(folder, { readOnly: true })
    try {
      const [message] = await sources(client, folder, [uid])
      return message?.source === undefined || message.uid !== uid
        ? undefined
        : { message, raw: message.source }
    } finally {
      lock.release()
    }
  }

  async function findIn(
    client: ImapFlow,
    messageId: string,
    sha256?: string
  ): Promise<FoundMessage | undefined> {
    for (const ref of await candidates(client, messageId)) {
      const found = await sourceAt(client, ref)
      if (found === undefined) continue
      const { raw } = found
      if (sha256 !== undefined && rawSha256(raw) !== sha256) continue
      const { envelope } = found.message
      return {
        ...ref,
        raw,
        messageId: envelope?.messageId,
        references: references(raw),
        subject: envelope?.subject,
        from: envelope?.from ?? [],
        replyTo: envelope?.replyTo ?? [],
        to: envelope?.to ?? [],
        cc: envelope?.cc ?? [],
      }
    }
    return undefined
  }

  /**
   * The Message-IDs of the messages in a folder received after `since` that name one of `ids` in
   * References or In-Reply-To; undefined for one that has no Message-ID.
   */
  async function naming(
    client: ImapFlow,
    folder: string,
    ids: readonly string[],
    since: Date
  ): Promise<(string | undefined)[]> {
    const lock = await client.getMailboxLock(folder, { readOnly: true })
    try {
      const uids = new Set<number>()
      for (const id of new Set(ids))
        for (const header of ["references", "in-reply-to"]) {
          const found = await client.search(
            // IMAP compares days, in a time zone of the server's choosing, so one day more.
            {
              since: new Date(since.getTime() - DAY_MS),
              header: { [header]: id },
            },
            { uid: true }
          )
          if (!Array.isArray(found))
            throw new BridgeError(
              "bridge_error",
              "Bridge did not answer the search"
            )
          for (const uid of found) uids.add(uid)
        }
      if (uids.size === 0) return []
      const fetched = await client.fetchAll(
        [...uids].join(","),
        {
          uid: true,
          internalDate: true,
          headers: ["message-id", "references", "in-reply-to"],
        },
        { uid: true }
      )
      return fetched.flatMap(({ headers, internalDate }) => {
        const received = new Date(internalDate ?? NaN).getTime()
        if (headers === undefined || Number.isNaN(received))
          throw new BridgeError(
            "bridge_error",
            "Bridge sent no headers or date"
          )
        // HEADER search is a substring match: confirm the exact id.
        const named = [
          ...idsNamed(headers, "references"),
          ...idsNamed(headers, "in-reply-to"),
        ].some((id) => ids.includes(id))
        return named && received > since.getTime()
          ? [idsNamed(headers, "message-id")[0]]
          : []
      })
    } finally {
      lock.release()
    }
  }

  return {
    identity: config.username,

    listFolders: () =>
      reading(() =>
        withImap(async (client) =>
          (await folders(client)).map((entry) => entry.path)
        )
      ),

    folderState: (folder) =>
      reading(() =>
        withImap(async (client) => {
          if (!(await exists(client, folder))) return undefined
          const status = await client.status(folder, {
            uidValidity: true,
            uidNext: true,
          })
          if (
            status === false ||
            status.uidValidity === undefined ||
            status.uidNext === undefined
          ) {
            throw new BridgeError(
              "bridge_error",
              "Bridge sent no folder status"
            )
          }
          return {
            uidValidity: String(status.uidValidity),
            uidNext: status.uidNext,
          }
        })
      ),

    listFlags: (folder, since) =>
      reading(() =>
        withImap(async (client) => {
          if (!(await exists(client, folder))) return undefined
          // Read-only (EXAMINE), and headers are fetched with BODY.PEEK: no flag can change.
          const lock = await client.getMailboxLock(folder, { readOnly: true })
          try {
            const found = await client.search({ since }, { uid: true })
            if (!Array.isArray(found) || client.mailbox === false) {
              throw new BridgeError(
                "bridge_error",
                "Bridge did not answer the search"
              )
            }
            const uidValidity = String(client.mailbox.uidValidity)
            const uids = found.sort((a, b) => b - a)
            const wanted = uids.slice(0, MAX_FLAG_MESSAGES)
            const messages: FlagList["messages"] = []
            for (let at = 0; at < wanted.length; at += FLAG_FETCH_BATCH) {
              const fetched = await client.fetchAll(
                wanted.slice(at, at + FLAG_FETCH_BATCH).join(","),
                { uid: true, flags: true, headers: ["message-id"] },
                { uid: true }
              )
              for (const message of fetched.sort((a, b) => b.uid - a.uid)) {
                if (message.flags === undefined) {
                  throw new BridgeError("bridge_error", "Bridge sent no flags")
                }
                const messageId =
                  messageIdOf(message.headers) ??
                  `proton:${folder}:${uidValidity}:${message.uid}`
                if (messageId.length > MAX_MESSAGE_ID_LENGTH) continue
                messages.push({ messageId, seen: message.flags.has("\\Seen") })
              }
            }
            return { messages, truncated: uids.length > wanted.length }
          } finally {
            lock.release()
          }
        })
      ),

    listEntries: (folder, fromUid, limit) =>
      reading(() =>
        withImap(async (client) => {
          if (!(await exists(client, folder))) return undefined
          // Read-only (EXAMINE): no flag can change.
          const lock = await client.getMailboxLock(folder, { readOnly: true })
          try {
            if (client.mailbox === false)
              throw new BridgeError("bridge_error", "Bridge opened no folder")
            const uidValidity = String(client.mailbox.uidValidity)
            const total = client.mailbox.exists
            const first = await placeOf(client, fromUid, total)
            const last = Math.min(total, first + limit - 1)
            if (first > last) return { uidValidity, entries: [], next: null }
            const places = Array.from(
              { length: last - first + 1 },
              (_, index) => first + index
            )
            const entries = (await readRows(client, places, "place")).map(
              (row) => ({
                uid: row.uid,
                id: row.id ?? null,
                messageId:
                  row.messageId === undefined ||
                  row.messageId.length > MAX_MESSAGE_ID_LENGTH
                    ? null
                    : row.messageId,
                from: row.from,
                date: row.date,
                seen: row.seen,
                starred: row.starred,
              })
            )
            const end = entries.at(-1)
            if (end === undefined)
              throw new BridgeError("bridge_error", "Bridge sent no messages")
            return {
              uidValidity,
              entries,
              next: last < total ? end.uid + 1 : null,
            }
          } finally {
            lock.release()
          }
        })
      ),

    fetchRaw: (folder, fromUid, limit) =>
      reading(() =>
        withImap(async (client) => {
          if (!(await exists(client, folder))) return undefined
          const lock = await client.getMailboxLock(folder, { readOnly: true })
          try {
            // Sizes first, so messages Bridge reports as oversize are never downloaded. A
            // message with no reported size counts as 0 here; its real bytes are counted below.
            const sized = (
              await client.fetchAll(
                `${fromUid}:*`,
                { uid: true, size: true },
                { uid: true }
              )
            )
              .filter((message) => message.uid >= fromUid)
              .sort((a, b) => a.uid - b.uid)
            const wanted: number[] = []
            const skipped: number[] = []
            let reported = MAX_PAGE_BYTES
            for (const message of sized) {
              if (wanted.length >= limit || skipped.length >= limit) break
              const size = message.size ?? 0
              if (size > MAX_MESSAGE_BYTES) {
                skipped.push(message.uid)
                continue
              }
              if (size > reported) break
              reported -= size
              wanted.push(message.uid)
            }
            // One message at a time, counting the bytes that arrive: the page never holds more
            // than MAX_PAGE_BYTES plus the one message that ends it, whatever Bridge reported.
            const messages: RawPage["messages"] = []
            let budget = MAX_PAGE_BYTES
            let firstUnreturnedUid: number | undefined
            for (const uid of wanted) {
              const [message] = await sources(client, folder, [uid])
              const raw = message?.source
              if (message === undefined || raw === undefined) continue
              if (raw.length > MAX_MESSAGE_BYTES) {
                skipped.push(uid)
                continue
              }
              if (raw.length > budget) {
                firstUnreturnedUid = uid
                break
              }
              budget -= raw.length
              messages.push({ uid: message.uid, raw })
            }
            return {
              messages,
              skipped: skipped
                .filter(
                  (uid) =>
                    firstUnreturnedUid === undefined || uid < firstUnreturnedUid
                )
                .sort((a, b) => a - b),
            }
          } finally {
            lock.release()
          }
        })
      ),

    locate: (messageId) =>
      withImap(async (client) => {
        const refs = await candidates(client, messageId)
        const [first] = refs
        if (refs.length < 2) return first
        let digest: string | undefined
        for (const ref of refs) {
          const found = await sourceAt(client, ref)
          if (found === undefined) continue
          const own = rawSha256(found.raw)
          if (own !== (digest ??= own))
            throw new BridgeError("id_shared", "several messages have this id")
        }
        return first
      }),

    find: (messageId, sha256) =>
      withImap((client) => findIn(client, messageId, sha256)),

    // Not a `reading` read: it holds one message, as `find` does, and never a page. Refused as
    // `busy` while core syncs, it would stop a reply the owner has just approved.
    threadMoved: (messageId, sha256, since) =>
      withImap(async (client) => {
        const target = await findIn(client, messageId, sha256)
        if (target === undefined) return false
        const headers = ["references", "in-reply-to", "message-id"] as const
        const ids = headers.flatMap((name) =>
          idsNamed(target.raw, name).slice(0, 1)
        )
        const listed = await folders(client)
        const used = (...uses: string[]) =>
          listed
            .filter((entry) => uses.includes(entry.specialUse ?? ""))
            .map((entry) => entry.path)
        const left = used("\\Drafts", "\\Trash", "\\Junk")
        const searched = new Set([...config.searchFolders, ...used("\\Sent")])
        for (const { path } of listed) {
          if (!searched.has(path) || left.includes(path)) continue
          for (const id of await naming(client, path, ids, since))
            // Proton's All Mail also lists what is in Drafts, Trash and Spam.
            if (
              id === undefined ||
              (await candidates(client, id, left)).length === 0
            )
              return true
        }
        return false
      }),

    summaries: (messageIds) =>
      withImap(async (client) => {
        const found = new Map<string, MailSummary>()
        for (const id of messageIds) {
          const [ref] = await candidates(client, id)
          if (ref === undefined) continue
          const lock = await client.getMailboxLock(ref.folder, {
            readOnly: true,
          })
          try {
            const [message] = await client.fetchAll(
              String(ref.uid),
              { uid: true, envelope: true },
              { uid: true }
            )
            const envelope = message?.envelope
            if (envelope === undefined || message?.uid !== ref.uid) continue
            const [sender] = envelope.from ?? []
            const from = [
              sender?.name,
              sender?.address === undefined ? undefined : `<${sender.address}>`,
            ]
              .filter((part) => part !== undefined && part !== "")
              .join(" ")
            found.set(
              id,
              mailSummary({
                subject: envelope.subject,
                from,
                date: envelope.date,
              })
            )
          } finally {
            lock.release()
          }
        }
        return found
      }),

    appendDraft: (raw) =>
      withImap(async (client) => {
        const folder = await special(client, "\\Drafts")
        const appended = await client.append(folder, raw, ["\\Draft", "\\Seen"])
        if (appended === false) {
          throw new BridgeError("bridge_error", "Bridge refused the draft")
        }
        return { folder, uid: appended.uid ?? null }
      }),

    locateDraft: (draftId) =>
      withImap(async (client) => {
        if (client.capabilities.get("MOVE") !== true) {
          throw new BridgeError("unsupported", "Bridge does not support MOVE")
        }
        await special(client, "\\Trash")
        const drafts = await special(client, "\\Drafts")
        const refs = await candidates(client, draftId, [drafts])
        if (refs.length > 1) {
          throw new BridgeError("bridge_error", "draft id is ambiguous")
        }
        return refs[0]
      }),

    moveToTrash: (refs) =>
      withImap(async (client) => {
        if (client.capabilities.get("MOVE") !== true) {
          // imapflow would emulate MOVE with COPY, a \Deleted flag and EXPUNGE.
          throw new BridgeError("unsupported", "Bridge does not support MOVE")
        }
        const trash = await special(client, "\\Trash")
        let moved = 0
        const byFolder = new Map<string, number[]>()
        for (const ref of refs) {
          if (ref.folder === trash) continue
          byFolder.set(ref.folder, [
            ...(byFolder.get(ref.folder) ?? []),
            ref.uid,
          ])
        }
        for (const [folder, uids] of byFolder) {
          const lock = await client.getMailboxLock(folder)
          try {
            // Only UIDs that exist are moved and counted.
            const existing = await present(client, uids)
            if (existing.length === 0) continue
            const result = await client.messageMove(existing.join(","), trash, {
              uid: true,
            })
            if (result === false) {
              throw new BridgeError("bridge_error", "Bridge refused the move")
            }
            // COPYUID (UIDPLUS) names each message the server moved.
            moved += result.uidMap?.size ?? existing.length
          } finally {
            lock.release()
          }
        }
        return { moved }
      }),

    send: async (mail) => {
      const secret = await password()
      const transport = createTransport(smtpOptions(config, secret))
      // The message is read only after Bridge took the login, so before that nothing was sent.
      let started = false
      transport.use("stream", (message, done) => {
        message.message.transform(
          () =>
            new Transform({
              transform(chunk, _encoding, next) {
                started = true
                next(null, chunk)
              },
            })
        )
        done()
      })
      try {
        const info = await transport.sendMail({
          ...mail,
          from: config.username,
          disableFileAccess: true,
          disableUrlAccess: true,
        })
        // Bridge sends to the recipients it took, so one it refused leaves the send half done.
        if (info.rejected.length > 0)
          throw sendOutcomeUnknown("Bridge refused some of the recipients")
        return { messageId: info.messageId }
      } catch (error) {
        // An SMTP reply code is Bridge's own refusal. A connection that broke once the message was
        // on its way proves neither outcome.
        if (started && !smtpRefused(error))
          throw sendOutcomeUnknown("Bridge broke off during a send")
        throw await remember(notOpened(smtpError(error)), secret)
      } finally {
        transport.close()
      }
    },
  }
}
