import { validateCoreApiConversationList } from "@eido/schemas"
import type { CoreApiAskResponse, CoreApiConversationGet } from "@eido/schemas"
import { loadConversation } from "@/lib/ask-search"
import { tracedFetch } from "@/lib/traced-fetch"

/** The default conversation core keeps when a question names no thread. */
export const MAIN_THREAD_ID = "ask"
export const MAIN_THREAD_NAME = "Main chat"
const UNTITLED_THREAD_NAME = "Untitled chat"
const THREAD_PAGE_SIZE = 100
const THREAD_PAGE_LIMIT = 5

/** One Ask thread. A bound thread searches only its collection's documents. */
export type Thread = {
  id: string
  name: string
  /** The collection the thread is bound to; null for a thread over every document. */
  scope: { collectionId: string; documentCount: number } | null
  /** The bound collection is archived: the thread stays readable and takes no new question. */
  archived: boolean
  lastActivityAt: string | null
}

/** The Main thread before core has said anything about it: every document, never archived. */
export const MAIN_THREAD: Thread = {
  id: MAIN_THREAD_ID,
  name: MAIN_THREAD_NAME,
  scope: null,
  archived: false,
  lastActivityAt: null,
}

export type ThreadsLoad =
  { status: "ready"; threads: Thread[] } | { status: "error" }

type Entry = {
  id: string
  title: string | null
  collectionId: string | null
  archived: boolean
  documentCount: number | null
  lastActivityAt: string
}

async function loadPage(
  offset: number,
  signal: AbortSignal
): Promise<{ entries: Entry[]; nextOffset: number | null } | undefined> {
  const params = new URLSearchParams({
    limit: String(THREAD_PAGE_SIZE),
    offset: String(offset),
  })
  const response = await tracedFetch(
    `/api/core/conversations?${params.toString()}`,
    { cache: "no-store", signal }
  )
  if (!response.ok) return undefined
  const checked = validateCoreApiConversationList(await response.json())
  return checked.ok
    ? {
        entries: checked.value.conversations,
        nextOffset: checked.value.nextOffset,
      }
    : undefined
}

/**
 * The thread list: the Main thread first, then every other thread by recent activity. The Main
 * thread is listed even before core has stored a turn for it.
 */
export function buildThreads(entries: readonly Entry[]): Thread[] {
  const main = entries.find((entry) => entry.id === MAIN_THREAD_ID)
  const others = entries.filter((entry) => entry.id !== MAIN_THREAD_ID)
  return [
    { ...MAIN_THREAD, lastActivityAt: main?.lastActivityAt ?? null },
    ...others.map((entry) => ({
      id: entry.id,
      name: entry.title ?? UNTITLED_THREAD_NAME,
      scope:
        entry.collectionId === null
          ? null
          : {
              collectionId: entry.collectionId,
              documentCount: entry.documentCount ?? 0,
            },
      archived: entry.archived,
      lastActivityAt: entry.lastActivityAt,
    })),
  ]
}

export async function loadThreads(signal: AbortSignal): Promise<ThreadsLoad> {
  try {
    const entries: Entry[] = []
    let offset: number | null = 0
    for (let page = 0; offset !== null && page < THREAD_PAGE_LIMIT; page += 1) {
      const loaded = await loadPage(offset, signal)
      if (loaded === undefined) return { status: "error" }
      entries.push(...loaded.entries)
      offset = loaded.nextOffset
    }
    return { status: "ready", threads: buildThreads(entries) }
  } catch {
    return { status: "error" }
  }
}

export function documentsLabel(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "document" : "documents"}`
}

/** "Oct 16" in the owner's time zone; the year is added only when the activity was in an earlier year. */
export function activityDate(
  iso: string,
  now: Date = new Date()
): string | undefined {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return undefined
  const sameYear = date.getFullYear() === now.getFullYear()
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(date)
}

/** The line under a thread's name: when it was last used, and for a bound thread its reach first. */
export function threadSubline(thread: Thread, now?: Date): string {
  const reach =
    thread.scope === null
      ? undefined
      : documentsLabel(thread.scope.documentCount)
  const date =
    thread.lastActivityAt === null
      ? undefined
      : activityDate(thread.lastActivityAt, now)
  return [reach, date].filter((part) => part !== undefined).join(" · ")
}

/** Names what a bound thread searches; the Main thread has none. */
export function scopeLine(thread: Thread): string | undefined {
  return thread.scope === null
    ? undefined
    : `Searching ${thread.name} · ${documentsLabel(thread.scope.documentCount)}`
}

const TERM_LIMIT = 60

/**
 * The scoped no-match sentence: names what was asked, the collection and its size. Only a bound
 * thread that searched something and found nothing has one; an empty collection keeps core's own wording.
 */
export function noMatchLabel(
  result: CoreApiAskResponse,
  question: string,
  thread: Thread
): string | undefined {
  if (thread.scope === null || result.status !== "no_match") return undefined
  if (result.coverage.searched === 0) return undefined
  const asked = question.trim()
  const term =
    asked.length > TERM_LIMIT
      ? `${asked.slice(0, TERM_LIMIT).trimEnd()}…`
      : asked
  return `No match found for "${term}" in ${thread.name} (${documentsLabel(thread.scope.documentCount)}).`
}

type CoreTurn = CoreApiConversationGet["turns"][number]

/** A turn read back from core: its text only, since a stored turn keeps no citations or counts. */
export type StoredTurn = Pick<CoreTurn, "route" | "readBy" | "alsoAsked"> & {
  id: string
  role: "user" | "assistant"
  text: string
  /** It was answered from the owner's own items. */
  cites: boolean
}

export function storedTurns(
  conversation: CoreApiConversationGet
): StoredTurn[] {
  return conversation.turns.flatMap((turn) =>
    turn.role === "summary"
      ? []
      : [
          {
            id: turn.id,
            role: turn.role,
            text: turn.text,
            cites: turn.sources.length > 0,
            ...(turn.route === undefined ? {} : { route: turn.route }),
            ...(turn.readBy === undefined ? {} : { readBy: turn.readBy }),
            ...(turn.alsoAsked === undefined
              ? {}
              : { alsoAsked: turn.alsoAsked }),
          },
        ]
  )
}

export type TranscriptLoad =
  { status: "ready"; turns: StoredTurn[] } | { status: "error" }

/** A thread core has stored nothing for yet is an empty transcript, not an error. */
export async function loadTranscript(
  id: string,
  signal: AbortSignal
): Promise<TranscriptLoad> {
  const loaded = await loadConversation(id, signal)
  if (loaded.status === "error") return { status: "error" }
  return {
    status: "ready",
    turns: loaded.status === "gone" ? [] : storedTurns(loaded.value),
  }
}
