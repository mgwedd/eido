import type { DatabaseSync } from "node:sqlite"
import type {
  CoreApiPreparedReplies,
  CoreApiReplyPreparation,
} from "@eido/schemas"
import { validateCoreApiReplyPreparation } from "@eido/schemas"
import { writeQueueFor } from "../db/write-queue"
import { sha256Hex } from "../digest/fingerprint"
import { INJECTION_REASONS } from "../inference/fence"
import type { InjectionReason } from "../inference/fence"
import { stillKnown } from "../memory/known"
import type { KnownMemories } from "../memory/types"
import { parseBrief } from "./brief"
import type { ConversationBrief } from "./brief"
import { REPLY_PREPARATION_VERSION } from "./prompt"

export type FailureReason = NonNullable<
  CoreApiPreparedReplies["replies"][number]["failure"]
>["reason"]

const FAILURE_REASONS: readonly FailureReason[] = [
  "no_reply_address",
  "cut_short",
  "refused_by_checks",
  "model_error",
]

/** How often one thread content is tried before it is left as failed. */
export const MAX_ATTEMPTS = 3
const RETRY_AFTER_MS = [15 * 60_000, 2 * 60 * 60_000]

export interface StoredPreparation {
  preparation: CoreApiReplyPreparation
  /** What the fence found in the material it was written from, for the approval card. */
  injectionReasons: InjectionReason[]
  /** The thread content it was written for. */
  fingerprint: string
  /** `preparationKey` of the content, prompt version, model and memories that made it. */
  key: string
}

/** What a conversation without an owed reply is about, in the place of a preparation. */
export interface StoredBrief {
  brief: ConversationBrief
  fingerprint: string
  key: string
}

export interface StoredFailure {
  key: string
  fingerprint: string
  failures: number
  reason: FailureReason
  /** When it is tried again, or null when it is not. */
  retryAt: string | null
}

export interface PreparationRow {
  stored?: StoredPreparation
  brief?: StoredBrief
  failure?: StoredFailure
}

type Memories = KnownMemories["memories"]

/** Without memories the key is what it was before there were any. */
export const preparationKey = (
  fingerprint: string,
  modelId: string,
  memories: Memories = []
): string =>
  sha256Hex(
    JSON.stringify([
      fingerprint,
      REPLY_PREPARATION_VERSION,
      modelId,
      ...(memories.length === 0 ? [] : [memories.map(memorySource)]),
    ])
  )

const MEMORY_SOURCE = "memory:"

/** A memory in `sources_json`: named with its words, so a changed one is another source. */
const memorySource = ({ id, text }: Memories[number]): string =>
  `${MEMORY_SOURCE}${id}:${sha256Hex(text)}`

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function parseResult(
  parsed: unknown
): Pick<StoredPreparation, "preparation" | "injectionReasons"> | undefined {
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("preparation" in parsed) ||
    !("injectionReasons" in parsed) ||
    !Array.isArray(parsed.injectionReasons)
  )
    return undefined
  const checked = validateCoreApiReplyPreparation(parsed.preparation)
  if (!checked.ok) return undefined
  const found: unknown[] = parsed.injectionReasons
  return {
    preparation: checked.value,
    injectionReasons: INJECTION_REASONS.filter((reason) =>
      found.includes(reason)
    ),
  }
}

/** The stored row of a thread. A preparation that no longer parses counts as none. */
export function readPreparation(
  db: DatabaseSync,
  threadRef: string
): PreparationRow {
  const row = db
    .prepare("SELECT * FROM reply_preparations WHERE thread_ref = ?")
    .get(threadRef)
  if (row === undefined) return {}
  const parsed = parseJson(row["result_json"])
  const result = parseResult(parsed)
  const brief =
    typeof parsed === "object" && parsed !== null && "brief" in parsed
      ? parseBrief(parsed.brief)
      : undefined
  const made = {
    fingerprint: String(row["fingerprint"]),
    key: String(row["prepared_key"]),
  }
  const reason = FAILURE_REASONS.find(
    (known) => known === row["failure_reason"]
  )
  return {
    ...(result === undefined ? {} : { stored: { ...result, ...made } }),
    ...(brief === undefined ? {} : { brief: { brief, ...made } }),
    ...(reason === undefined
      ? {}
      : {
          failure: {
            key: String(row["failed_key"]),
            fingerprint: String(row["failed_fingerprint"]),
            failures: Number(row["failures"]),
            reason,
            retryAt:
              typeof row["retry_at"] === "string" ? row["retry_at"] : null,
          },
        }),
  }
}

/**
 * Stores a preparation over the thread's row and clears its failure. `sources` are the documents it
 * was written from, and `memories` what the owner told eido that shaped it. False, with nothing
 * stored, when the text of one was purged, or a memory changed or deleted, while the model worked:
 * the preparation would outlive it.
 */
export function writePreparation(
  db: DatabaseSync,
  threadRef: string,
  stored: StoredPreparation | StoredBrief,
  sources: readonly string[],
  memories: { used: Memories; known: () => KnownMemories } = {
    used: [],
    known: () => ({ memories: [] }),
  }
): Promise<boolean> {
  return writeQueueFor(db).run(() => {
    if (!stillKnown(memories.used, memories.known())) return false
    // Only messages are ever purged; a mail may have no text of its own.
    const purged = db
      .prepare(
        `SELECT 1 FROM document_text t JOIN documents d ON d.sha256 = t.sha256
         WHERE d.source = 'messages' AND t.body = ''
           AND t.sha256 IN (SELECT value FROM json_each(?))`
      )
      .get(JSON.stringify(sources))
    if (purged !== undefined) return false
    db.prepare(
      `INSERT OR REPLACE INTO reply_preparations
         (thread_ref, fingerprint, prepared_key, result_json, sources_json)
       VALUES (?, ?, ?, ?, ?)`
    ).run(
      threadRef,
      stored.fingerprint,
      stored.key,
      JSON.stringify(
        "brief" in stored
          ? { brief: stored.brief }
          : {
              preparation: stored.preparation,
              injectionReasons: stored.injectionReasons,
            }
      ),
      JSON.stringify([...sources, ...memories.used.map(memorySource)])
    )
    return true
  })
}

/** Records a failed attempt beside the last good preparation, which stays. */
export function writeFailure(
  db: DatabaseSync,
  threadRef: string,
  failed: { key: string; fingerprint: string; reason: FailureReason },
  now: Date
): Promise<void> {
  return writeQueueFor(db).run(() => {
    const before = readPreparation(db, threadRef).failure
    const failures = before?.key === failed.key ? before.failures + 1 : 1
    const wait =
      // Nothing about the thread changes who wrote it, so asking again would not help.
      failed.reason === "no_reply_address" || failures >= MAX_ATTEMPTS
        ? undefined
        : RETRY_AFTER_MS[failures - 1]
    db.prepare(
      `INSERT INTO reply_preparations
         (thread_ref, failed_key, failed_fingerprint, failures, failure_reason, retry_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (thread_ref) DO UPDATE SET failed_key = excluded.failed_key,
         failed_fingerprint = excluded.failed_fingerprint, failures = excluded.failures,
         failure_reason = excluded.failure_reason, retry_at = excluded.retry_at`
    ).run(
      threadRef,
      failed.key,
      failed.fingerprint,
      failures,
      failed.reason,
      wait === undefined ? null : new Date(now.getTime() + wait).toISOString()
    )
  })
}

/** Drops the rows of threads that wait for nothing: answered, dismissed, cleared or gone. */
export function prunePreparations(
  db: DatabaseSync,
  waitingRefs: readonly string[]
): Promise<void> {
  return writeQueueFor(db).run(() => {
    db.prepare(
      "DELETE FROM reply_preparations WHERE thread_ref NOT IN (SELECT value FROM json_each(?))"
    ).run(JSON.stringify(waitingRefs))
  })
}

/**
 * Drops every preparation written with a memory that is not in `known` as it was: it was changed
 * or deleted, and what it shaped goes with it. The thread is then prepared again. Call it when a
 * memory changes; a run does it first as well, in case eido stopped in between.
 */
export function dropStalePreparations(
  db: DatabaseSync,
  known: KnownMemories
): Promise<void> {
  return writeQueueFor(db).run(() => {
    db.prepare(
      `DELETE FROM reply_preparations WHERE EXISTS (
         SELECT 1 FROM json_each(sources_json)
         WHERE substr(value, 1, ${String(MEMORY_SOURCE.length)}) = '${MEMORY_SOURCE}'
           AND value NOT IN (SELECT value FROM json_each(?)))`
    ).run(JSON.stringify(known.memories.map(memorySource)))
  })
}
