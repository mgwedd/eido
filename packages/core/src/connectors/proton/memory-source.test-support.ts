import type { GateMailEntries } from "@eido/schemas"
import type { ProtonMailSource } from "./source"

const encoder = new TextEncoder()

/** Raw RFC 5322 text with CRLF line endings, as bytes. All content is ASCII (wire encodings carry the rest). */
export function raw(lines: string[]): Uint8Array {
  return encoder.encode(lines.join("\r\n") + "\r\n")
}

/** A plain single-part message. */
export function plainMessage(
  id: string,
  options: {
    subject?: string
    body?: string
    date?: string
    extra?: string[]
  } = {}
): Uint8Array {
  return raw([
    "From: Ada Example <ada@example.com>",
    "To: Assistant <assistant@example.com>",
    `Subject: ${options.subject ?? `subject ${id}`}`,
    `Message-ID: <${id}@example.com>`,
    `Date: ${options.date ?? "Mon, 05 Oct 2026 10:00:00 +0000"}`,
    ...(options.extra ?? []),
    "Content-Type: text/plain; charset=utf-8",
    "",
    options.body ?? `body ${id}`,
  ])
}

/** One entry of a flags listing. Without `received` the message is always recent. */
type Flag = { messageId: string; seen: boolean; received?: string }

type Folder = {
  uidValidity: string
  uidNext: number
  messages: { uid: number; raw: Uint8Array }[]
  skipped: number[]
}

export type Entry = GateMailEntries["entries"][number]

/** An in-memory mail source that records every call, and can fail on demand. */
export class MemorySource implements ProtonMailSource {
  readonly folders = new Map<string, Folder>()
  readonly calls: string[] = []
  /** Throws on the n-th (1-based) fetchRaw call, once. */
  failFetchOn: { call: number; error: Error } | undefined
  failAll: Error | undefined
  /** What listFlags answers from, newest first, and the most it returns at once. */
  flags: Flag[] = []
  flagLimit = 2000
  failFlags: Error | undefined
  /** What listEntries answers from: each folder's UIDVALIDITY and its messages in UID order. */
  readonly entries = new Map<
    string,
    { uidValidity: string; entries: Entry[] }
  >()
  /** Runs before each listEntries answer; it can throw, or change what is there. */
  onEntries: ((folder: string, fromUid: number) => void) | undefined
  private fetches = 0

  addFolder(
    name: string,
    uidValidity: string,
    messages: { uid: number; raw: Uint8Array }[] = []
  ): void {
    const uidNext = Math.max(0, ...messages.map((m) => m.uid)) + 1
    this.folders.set(name, {
      uidValidity,
      uidNext,
      messages: [...messages],
      skipped: [],
    })
  }

  skipUid(name: string, uid: number): void {
    const folder = this.folder(name)
    folder.skipped.push(uid)
    folder.uidNext = Math.max(folder.uidNext, uid + 1)
  }

  /** Server renumbers the folder: a new UIDVALIDITY and new UIDs for the same mail. */
  renumber(name: string, uidValidity: string, firstUid: number): void {
    const folder = this.folder(name)
    folder.uidValidity = uidValidity
    folder.messages = folder.messages.map((m, i) => ({
      uid: firstUid + i,
      raw: m.raw,
    }))
    folder.skipped = folder.skipped.map(
      (_, i) => firstUid + folder.messages.length + i
    )
    folder.uidNext = firstUid + folder.messages.length + folder.skipped.length
  }

  private folder(name: string): Folder {
    const folder = this.folders.get(name)
    if (folder === undefined) throw new Error(`no folder ${name}`)
    return folder
  }

  private enter(call: string): void {
    this.calls.push(call)
    if (this.failAll !== undefined) throw this.failAll
  }

  listFolders(): Promise<string[]> {
    return this.run(() => {
      this.enter("listFolders")
      return [...this.folders.keys()]
    })
  }

  folderState(
    folder: string
  ): Promise<{ uidValidity: string; uidNext: number }> {
    return this.run(() => {
      this.enter(`folderState ${folder}`)
      const f = this.folder(folder)
      return { uidValidity: f.uidValidity, uidNext: f.uidNext }
    })
  }

  fetchRaw(
    folder: string,
    fromUid: number,
    limit: number
  ): Promise<{
    messages: { uid: number; raw: Uint8Array }[]
    skipped: number[]
  }> {
    return this.run(() => {
      this.enter(`fetchRaw ${folder} ${fromUid} ${limit}`)
      this.fetches++
      if (this.failFetchOn?.call === this.fetches) throw this.failFetchOn.error
      const f = this.folder(folder)
      const uids = [...f.messages.map((message) => message.uid), ...f.skipped]
        .filter((uid) => uid >= fromUid)
        .sort((a, b) => a - b)
        .slice(0, limit)
      return {
        messages: f.messages
          .filter((message) => uids.includes(message.uid))
          .sort((a, b) => a.uid - b.uid),
        skipped: f.skipped
          .filter((uid) => uids.includes(uid))
          .sort((a, b) => a - b),
      }
    })
  }

  listFlags(
    folder: string,
    since: string
  ): Promise<{
    messages: { messageId: string; seen: boolean }[]
    truncated: boolean
  }> {
    return this.run(() => {
      this.enter(`listFlags ${folder} ${since}`)
      if (this.failFlags !== undefined) throw this.failFlags
      const found = this.flags.filter(
        ({ received }) => received === undefined || received >= since
      )
      return {
        messages: found
          .slice(0, this.flagLimit)
          .map(({ messageId, seen }) => ({ messageId, seen })),
        truncated: found.length > this.flagLimit,
      }
    })
  }

  listEntries(
    folder: string,
    fromUid: number,
    limit: number
  ): Promise<GateMailEntries> {
    return this.run(() => {
      this.enter(`listEntries ${folder} ${fromUid} ${limit}`)
      this.onEntries?.(folder, fromUid)
      const found = this.entries.get(folder)
      if (found === undefined) throw new Error(`no folder ${folder}`)
      const from = found.entries.filter(({ uid }) => uid >= fromUid)
      return {
        uidValidity: found.uidValidity,
        entries: from.slice(0, limit),
        next: from[limit]?.uid ?? null,
      }
    })
  }

  private run<T>(fn: () => T): Promise<T> {
    try {
      return Promise.resolve(fn())
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error("failed")
      )
    }
  }
}
