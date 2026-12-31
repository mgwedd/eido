import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { validateAskReader } from "@eido/schemas"
import type { AskReader, AskRoute } from "@eido/schemas"
import { writeQueueFor } from "../db/write-queue"
import { deriveDigestFingerprint, fingerprintTurns } from "./fingerprint"
import type { SummaryStart } from "./compact"
import { TURN_IN_USE_SQL, isLeftOut } from "./left-out"
import {
  dropPassages,
  ensureIndex,
  indexTurn,
  replaceDigestPassages,
  searchIndex,
} from "./search-index"
import type {
  ConversationDigest,
  ConversationInfo,
  RawTurn,
  SearchHit,
  SearchKind,
  SourceTag,
} from "./types"

export type { SearchKind }
export type SearchOptions = { limit?: number; kind?: SearchKind | "any" }

export type ContextHit = ConversationDigest & { score: number }

export interface ConversationStore {
  /**
   * Start a conversation with a new id, bound to `collectionId` when given. The binding and the
   * title never change afterwards. The caller checks that the collection exists.
   */
  createConversation(opts: {
    collectionId?: string
    title?: string
  }): Promise<ConversationInfo>
  /** The conversation's row, or undefined when it does not exist. */
  getConversation(conversationId: string): ConversationInfo | undefined
  /**
   * Add a raw turn, once. It is never edited, and deleted only as an answer that cites a text that
   * was removed or edited. Creates the conversation on its first turn. An assistant turn may carry
   * the `route` Ask took, who wrote it and who else was sent items for it. `documents` are the ids of
   * what an answer cites: one that cites a text that was removed or edited while it was written is
   * refused, and nothing is stored.
   */
  appendTurn(
    conversationId: string,
    turn: RawTurn,
    documents?: readonly string[]
  ): Promise<void>
  /** Whether a turn with this id is stored, in any conversation. */
  hasTurn(turnId: string): boolean
  /**
   * The raw turns of a conversation in order; empty when it does not exist. This is the transcript
   * the owner reads. A prompt or a digest takes `turnsForModel`.
   */
  getTurns(conversationId: string): RawTurn[]
  /** The turns a model may read: the transcript without those left out (`leaveOutTurns`). */
  turnsForModel(conversationId: string): RawTurn[]
  /**
   * The owner's own turns (role `user`) across every conversation, oldest first, strictly after
   * `since` when given. A turn at exactly `since` is cleared with the rest of that moment's history.
   */
  userTurnsSince(since?: string): RawTurn[]
  /** The assistant's turns across every conversation, with the same cut-off as `userTurnsSince`. */
  assistantTurnsSince(since?: string): RawTurn[]
  /** When the owner last reset Ask's leanings (#1298), or undefined when they never did. */
  leaningsResetAt(): string | undefined
  /** Count leanings again from `at` (ISO 8601). No turn is deleted. */
  resetLeanings(at: string): Promise<void>
  /** Fingerprint of the turns for the model (#48), or undefined when there are none. */
  fingerprint(conversationId: string): string | undefined
  /** Best first. A turn that was left out is never found. */
  searchConversations(query: string, opts?: SearchOptions): SearchHit[]
  /** Brings the search index in line after texts were removed, with the answers that cite them. */
  refreshIndex(): void
  /**
   * Store the final compaction of `turns` as the conversation's digest, replacing the old one
   * and its index entry. `parentRawFingerprint` is the fingerprint of the turns it summarized;
   * `start` is the model's summary of them before references were appended, and their count.
   * Undefined, with nothing stored, when one of those turns was removed or left out while it was
   * written.
   */
  putDigest(
    conversationId: string,
    text: string,
    parentRawFingerprint: string,
    createdAt: string,
    start: SummaryStart
  ): Promise<ConversationDigest | undefined>
  getConversationDigest(conversationId: string): ConversationDigest | undefined
  /** The stored digest's summary and turn count, for the next build to fold new turns into. */
  digestStart(conversationId: string): SummaryStart | undefined
  /** Digests matching `query`, best first, one per conversation, with their parent link. */
  retrieveContext(query: string, opts?: { limit?: number }): ContextHit[]
  /** Idle for at least `ttlMinutes` at `now`, and no digest of its current turns for the model. */
  dueForDigest(now: Date, ttlMinutes: number): string[]
  /**
   * Takes out of the search index what `leaveOutTurns` left out. Called after its transaction has
   * committed. Safe to repeat, and opening the store does the same after a stop in between.
   */
  dropLeftOut(): void
  /** The tag of `sourceRef` in this conversation: the existing one, or the next unused `M<n>`. */
  allocateSourceTag(conversationId: string, sourceRef: string): Promise<string>
  resolveSourceTag(conversationId: string, tag: string): string | undefined
  sourceTags(conversationId: string): SourceTag[]
}

export interface ConversationStoreDeps {
  /** The data plane database (`eido-data.db`). */
  db: DatabaseSync
  /** The search index file, from `openConversationIndex`. */
  index: DatabaseSync
  /** Injected clock; stamps `last_activity_at`. */
  now?: () => Date
}

function readSources(json: string): string[] {
  const parsed: unknown = JSON.parse(json)
  return Array.isArray(parsed)
    ? parsed.filter((s): s is string => typeof s === "string")
    : []
}

const ROUTES = [
  "search",
  "read",
  "propose",
  "chat",
] as const satisfies readonly AskRoute[]

function reader(value: unknown): AskReader[] {
  const checked = validateAskReader(value)
  return checked.ok ? [checked.value] : []
}

/** The readers a column holds, one or a list of them. */
function readReaders(json: unknown): AskReader[] {
  if (typeof json !== "string") return []
  const parsed: unknown = JSON.parse(json)
  return Array.isArray(parsed) ? parsed.flatMap(reader) : reader(parsed)
}

function toTurn(row: Record<string, unknown>): RawTurn {
  const route = ROUTES.find((r) => r === row["route"])
  const [readBy] = readReaders(row["read_by_json"])
  const alsoAsked = readReaders(row["also_asked_json"])
  return {
    id: String(row["id"]),
    role: row["role"] === "assistant" ? "assistant" : "user",
    text: String(row["text"]),
    at: String(row["at"]),
    sources: readSources(String(row["sources_json"])),
    ...(route === undefined ? {} : { route }),
    ...(readBy === undefined ? {} : { readBy }),
    ...(alsoAsked.length === 0 ? {} : { alsoAsked }),
  }
}

const TURN_COLUMNS =
  "id, role, text, at, sources_json, route, read_by_json, also_asked_json"

function toConversation(row: Record<string, unknown>): ConversationInfo {
  const collectionId = row["collection_id"]
  const title = row["title"]
  return {
    id: String(row["id"]),
    createdAt: String(row["created_at"]),
    lastActivityAt: String(row["last_activity_at"]),
    collectionId: typeof collectionId === "string" ? collectionId : null,
    title: typeof title === "string" ? title : null,
  }
}

const CONVERSATION_COLUMNS =
  "id, created_at, last_activity_at, collection_id, title"

function toDigest(row: Record<string, unknown>): ConversationDigest {
  return {
    conversationId: String(row["conversation_id"]),
    fingerprint: String(row["fingerprint"]),
    parentRawFingerprint: String(row["parent_raw_fingerprint"]),
    text: String(row["text"]),
    createdAt: String(row["created_at"]),
  }
}

/** `work` in its own transaction, on the connection's write queue. */
function transaction<T>(db: DatabaseSync, work: () => T): Promise<T> {
  return writeQueueFor(db).run(() => {
    db.exec("BEGIN IMMEDIATE")
    try {
      const result = work()
      db.exec("COMMIT")
      return result
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  })
}

/** Whether an answer cites a text that is gone, or `documents` holds an earlier version of one. */
function citesRemovedText(
  db: DatabaseSync,
  conversationId: string,
  tags: readonly string[],
  documents: readonly string[]
): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM conversation_source_tags t
         JOIN document_heads h ON h.source = 'messages' AND h.source_ref = t.source_ref
         WHERE t.conversation_id = ? AND t.tag IN (SELECT value FROM json_each(?))
           AND h.sha256 IS NULL
         UNION ALL
         SELECT 1 FROM documents d
         JOIN document_heads h ON h.source = d.source AND h.source_ref = d.source_ref
         WHERE d.source = 'messages' AND d.sha256 IN (SELECT value FROM json_each(?))
           AND h.sha256 IS NOT d.sha256
         LIMIT 1`
      )
      .get(conversationId, JSON.stringify(tags), JSON.stringify(documents)) !==
    undefined
  )
}

export function createConversationStore(
  deps: ConversationStoreDeps
): ConversationStore {
  const { db, index } = deps
  const now = deps.now ?? ((): Date => new Date())
  function getTurns(conversationId: string): RawTurn[] {
    return db
      .prepare(
        `SELECT ${TURN_COLUMNS} FROM conversation_turns WHERE conversation_id = ? ORDER BY seq`
      )
      .all(conversationId)
      .map(toTurn)
  }

  function turnsForModel(conversationId: string): RawTurn[] {
    return db
      .prepare(
        `SELECT ${TURN_COLUMNS} FROM conversation_turns WHERE conversation_id = ? AND ${TURN_IN_USE_SQL} ORDER BY seq`
      )
      .all(conversationId)
      .map(toTurn)
  }

  function getConversationDigest(
    conversationId: string
  ): ConversationDigest | undefined {
    const row = db
      .prepare(
        "SELECT conversation_id, fingerprint, parent_raw_fingerprint, text, created_at FROM conversation_digests WHERE conversation_id = ?"
      )
      .get(conversationId)
    return row === undefined ? undefined : toDigest(row)
  }

  function fingerprint(conversationId: string): string | undefined {
    const turns = turnsForModel(conversationId)
    return turns.length === 0 ? undefined : fingerprintTurns(turns)
  }

  const refreshIndex = (): void =>
    ensureIndex(index, {
      turns: db
        .prepare(
          `SELECT conversation_id, id, seq, text FROM conversation_turns WHERE ${TURN_IN_USE_SQL} ORDER BY conversation_id, seq`
        )
        .all()
        .map((r) => ({
          conversationId: String(r["conversation_id"]),
          turnId: String(r["id"]),
          seq: Number(r["seq"]),
          text: String(r["text"]),
        })),
      digests: db
        .prepare("SELECT conversation_id, text FROM conversation_digests")
        .all()
        .map((r) => ({
          conversationId: String(r["conversation_id"]),
          text: String(r["text"]),
        })),
    })
  refreshIndex()

  function getConversation(
    conversationId: string
  ): ConversationInfo | undefined {
    const row = db
      .prepare(`SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE id = ?`)
      .get(conversationId)
    return row === undefined ? undefined : toConversation(row)
  }

  function turnsSince(role: "user" | "assistant", since?: string): RawTurn[] {
    const cutoff = since === undefined ? undefined : Date.parse(since)
    if (cutoff !== undefined && Number.isNaN(cutoff)) {
      throw new RangeError("`since` must be an ISO 8601 timestamp")
    }
    return db
      .prepare(
        `SELECT ${TURN_COLUMNS} FROM conversation_turns WHERE role = ? ORDER BY at, conversation_id, seq`
      )
      .all(role)
      .map(toTurn)
      .filter((t) => cutoff === undefined || Date.parse(t.at) > cutoff)
  }

  return {
    async createConversation(opts) {
      const stamp = now().toISOString()
      const created: ConversationInfo = {
        id: randomUUID(),
        createdAt: stamp,
        lastActivityAt: stamp,
        collectionId: opts.collectionId ?? null,
        title: opts.title ?? null,
      }
      await transaction(db, () => {
        db.prepare(
          "INSERT INTO conversations (id, created_at, last_activity_at, collection_id, title) VALUES (?, ?, ?, ?, ?)"
        ).run(
          created.id,
          created.createdAt,
          created.lastActivityAt,
          created.collectionId,
          created.title
        )
      })
      return created
    },

    getConversation,

    async appendTurn(conversationId, turn, documents = []) {
      if (Number.isNaN(Date.parse(turn.at))) {
        throw new RangeError("a turn's `at` must be an ISO 8601 timestamp")
      }
      const seq = await transaction(db, () => {
        if (citesRemovedText(db, conversationId, turn.sources, documents))
          throw new Error("a cited text was removed while it was read")
        const stamp = now().toISOString()
        db.prepare(
          "INSERT OR IGNORE INTO conversations (id, created_at, last_activity_at) VALUES (?, ?, ?)"
        ).run(conversationId, stamp, stamp)
        const next = Number(
          db
            .prepare(
              "SELECT coalesce(max(seq), -1) + 1 AS next FROM conversation_turns WHERE conversation_id = ?"
            )
            .get(conversationId)?.["next"] ?? 0
        )
        db.prepare(
          "INSERT INTO conversation_turns (id, conversation_id, seq, role, text, at, sources_json, route, read_by_json, also_asked_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).run(
          turn.id,
          conversationId,
          next,
          turn.role,
          turn.text,
          turn.at,
          JSON.stringify(turn.sources),
          turn.route ?? null,
          turn.readBy === undefined ? null : JSON.stringify(turn.readBy),
          turn.alsoAsked === undefined ? null : JSON.stringify(turn.alsoAsked)
        )
        db.prepare(
          "UPDATE conversations SET last_activity_at = ? WHERE id = ?"
        ).run(stamp, conversationId)
        return next
      })
      // The memory it was written with can be gone before it is stored.
      if (isLeftOut(db, turn.id)) return
      indexTurn(index, {
        conversationId,
        turnId: turn.id,
        seq,
        text: turn.text,
      })
    },

    hasTurn(turnId) {
      return (
        db
          .prepare("SELECT 1 FROM conversation_turns WHERE id = ?")
          .get(turnId) !== undefined
      )
    },

    getTurns,
    turnsForModel,
    fingerprint,

    userTurnsSince(since) {
      return turnsSince("user", since)
    },

    assistantTurnsSince(since) {
      return turnsSince("assistant", since)
    },

    leaningsResetAt() {
      const row = db
        .prepare("SELECT reset_at FROM ask_leanings_reset WHERE id = 1")
        .get()
      return row === undefined ? undefined : String(row["reset_at"])
    },

    async resetLeanings(at) {
      if (Number.isNaN(Date.parse(at))) {
        throw new RangeError("a reset's `at` must be an ISO 8601 timestamp")
      }
      await transaction(db, () => {
        db.prepare(
          "INSERT INTO ask_leanings_reset (id, reset_at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET reset_at = excluded.reset_at"
        ).run(at)
      })
    },

    refreshIndex,

    searchConversations(query, opts) {
      // The index is a file of its own, so it can be behind the database: a write to it that failed
      // must not bring back what the owner had left out.
      return searchIndex(index, query, opts).filter((hit) =>
        hit.turnId === undefined
          ? getConversationDigest(hit.conversationId) !== undefined
          : !isLeftOut(db, hit.turnId)
      )
    },

    async putDigest(
      conversationId,
      text,
      parentRawFingerprint,
      createdAt,
      start
    ) {
      const digest: ConversationDigest = {
        conversationId,
        fingerprint: deriveDigestFingerprint(parentRawFingerprint, text),
        parentRawFingerprint,
        text,
        createdAt,
      }
      const stored = await transaction(db, () => {
        const covered = turnsForModel(conversationId).slice(
          0,
          start.coveredTurns
        )
        if (fingerprintTurns(covered) !== parentRawFingerprint) return false
        db.prepare(
          "DELETE FROM conversation_digests WHERE conversation_id = ?"
        ).run(conversationId)
        db.prepare(
          "INSERT INTO conversation_digests (conversation_id, fingerprint, parent_raw_fingerprint, text, created_at, summary, covered_turns) VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).run(
          conversationId,
          digest.fingerprint,
          parentRawFingerprint,
          text,
          createdAt,
          start.summary,
          start.coveredTurns
        )
        return true
      })
      if (!stored) return undefined
      // As it is stored now: it can be gone again.
      replaceDigestPassages(
        index,
        conversationId,
        getConversationDigest(conversationId)?.text
      )
      return digest
    },

    getConversationDigest,

    digestStart(conversationId) {
      const row = db
        .prepare(
          "SELECT summary, covered_turns FROM conversation_digests WHERE conversation_id = ?"
        )
        .get(conversationId)
      return row === undefined
        ? undefined
        : {
            summary: String(row["summary"]),
            coveredTurns: Number(row["covered_turns"]),
          }
    },

    retrieveContext(query, opts) {
      const limit = opts?.limit ?? 5
      const seen = new Set<string>()
      const out: ContextHit[] = []
      // A digest has one hit per matching paragraph; keep each conversation's best.
      for (const hit of searchIndex(index, query, { kind: "digest" })) {
        if (seen.has(hit.conversationId)) continue
        const digest = getConversationDigest(hit.conversationId)
        if (digest === undefined) continue
        seen.add(hit.conversationId)
        out.push({ ...digest, score: hit.score })
        if (out.length >= limit) break
      }
      return out
    },

    dueForDigest(at, ttlMinutes) {
      const cutoff = at.getTime() - ttlMinutes * 60_000
      return db
        .prepare("SELECT id, last_activity_at FROM conversations ORDER BY id")
        .all()
        .filter((r) => Date.parse(String(r["last_activity_at"])) <= cutoff)
        .map((r) => String(r["id"]))
        .filter(
          (id) =>
            getConversationDigest(id)?.parentRawFingerprint !== fingerprint(id)
        )
    },

    dropLeftOut() {
      dropPassages(
        index,
        db
          .prepare("SELECT turn_id FROM conversation_turns_left_out")
          .all()
          .map((row) => String(row["turn_id"])),
        db
          .prepare("SELECT conversation_id FROM conversation_digests")
          .all()
          .map((row) => String(row["conversation_id"]))
      )
    },

    allocateSourceTag(conversationId, sourceRef) {
      return transaction(db, () => {
        const existing = db
          .prepare(
            "SELECT tag FROM conversation_source_tags WHERE conversation_id = ? AND source_ref = ?"
          )
          .get(conversationId, sourceRef)
        if (existing !== undefined) return String(existing["tag"])
        // Rows are never deleted, so the highest number ever used is the highest present.
        const next =
          Number(
            db
              .prepare(
                "SELECT coalesce(max(CAST(substr(tag, 2) AS INTEGER)), 0) AS n FROM conversation_source_tags WHERE conversation_id = ?"
              )
              .get(conversationId)?.["n"] ?? 0
          ) + 1
        const tag = `M${String(next)}`
        db.prepare(
          "INSERT INTO conversation_source_tags (conversation_id, tag, source_ref) VALUES (?, ?, ?)"
        ).run(conversationId, tag, sourceRef)
        return tag
      })
    },

    resolveSourceTag(conversationId, tag) {
      const row = db
        .prepare(
          "SELECT source_ref FROM conversation_source_tags WHERE conversation_id = ? AND tag = ?"
        )
        .get(conversationId, tag)
      return row === undefined ? undefined : String(row["source_ref"])
    },

    sourceTags(conversationId) {
      return db
        .prepare(
          "SELECT tag, source_ref FROM conversation_source_tags WHERE conversation_id = ? ORDER BY CAST(substr(tag, 2) AS INTEGER)"
        )
        .all(conversationId)
        .map((r) => ({
          tag: String(r["tag"]),
          sourceRef: String(r["source_ref"]),
        }))
    },
  }
}
