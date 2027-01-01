import type { DatabaseSync } from "node:sqlite"
import { writeQueueFor } from "../db/write-queue"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import { TOPIC_LINE, keptAs, summaryMaker } from "./summary"
import type { HiddenFrom, SummaryReader } from "./summary"
import { topicKey } from "./topics"
import type { AccessTopic, Sure } from "./topics"
import { memoryVersion, unitKey } from "./units"
import type { AccessUnit, UnitRef } from "./units"

// What the model on the Mac made of an item, kept beside the index (ADR 0023). A read names the
// item's version and the topic's definition, so neither an older text nor an older definition is
// ever answered for.

type Unit = Pick<AccessUnit, "area" | "id" | "version" | "sources" | "ref">

/** What `access_sources` calls the payment behind an item; any other item names its documents. */
const paymentSource = (transaction: string): string =>
  `transaction:${transaction}`

/** How sure the model was of each of these topics, by topic id. One it lacks was not judged. */
export function readTopics(
  db: DatabaseSync,
  unit: Pick<Unit, "area" | "id" | "version">,
  topics: readonly AccessTopic[],
  modelId: string
): Map<string, Sure> {
  const stored = new Map(
    db
      .prepare(
        `SELECT t.topic, t.sure FROM access_topics t JOIN access_items i ON i.item = t.item
         WHERE i.item = ? AND i.version = ?`
      )
      .all(unitKey(unit), unit.version)
      .map(
        ({ topic, sure }) =>
          [String(topic), sure === null ? null : Number(sure)] as const
      )
  )
  const found = new Map<string, Sure>()
  for (const topic of topics) {
    const sure = stored.get(topicKey(topic, modelId))
    if (sure !== undefined) found.set(topic.id, sure)
  }
  return found
}

export interface StoredSummary {
  cap: number
  text: string
}

/** The longest summary made in at most `length` characters with exactly this hidden from it. */
export function readSummary(
  db: DatabaseSync,
  unit: Unit,
  length: number,
  hidden: HiddenFrom,
  modelId: string
): StoredSummary | undefined {
  const row = db
    .prepare(
      `SELECT s.cap, s.text FROM access_summaries s JOIN access_items i ON i.item = s.item
       WHERE i.item = ? AND i.version = ? AND s.hide = ? AND s.maker = ? AND s.cap <= ?
         -- The line that says what a conversation is about is no summary.
         AND (s.cap = ? OR s.cap > ${String(TOPIC_LINE)})
       ORDER BY s.cap DESC LIMIT 1`
    )
    .get(
      unitKey(unit),
      unit.version,
      keptAs(hidden),
      summaryMaker(modelId, hidden),
      length,
      length
    )
  return row === undefined
    ? undefined
    : { cap: Number(row["cap"]), text: String(row["text"]) }
}

/** Whether everything the item was read from is still there. */
function isThere(db: DatabaseSync, { ref, version, sources }: Unit): boolean {
  if (ref.kind === "transaction")
    return (
      db
        .prepare("SELECT 1 FROM transactions WHERE id = ?")
        .get(ref.transaction) !== undefined
    )
  // A memory has no document to go with it: the store drops its row when it goes or changes.
  if (ref.kind === "memory") {
    const text = db
      .prepare("SELECT text FROM memories WHERE id = ?")
      .get(ref.memory)?.["text"]
    return typeof text === "string" && memoryVersion(text) === version
  }
  const live = db.prepare(
    `SELECT 1 FROM documents d JOIN document_text t ON t.sha256 = d.sha256
     WHERE d.sha256 = ? AND ${LIVE_DOCUMENT_PREDICATE}`
  )
  return sources.every((sha256) => live.get(sha256) !== undefined)
}

/**
 * Runs `save` with the item's row at this version, dropping what an older version left. Nothing is
 * kept when what is behind the item went away meanwhile: a text the owner unsent, or a memory they
 * deleted or changed, while the model was reading it must not come back as a summary.
 */
function keep(
  db: DatabaseSync,
  unit: Unit,
  save: (item: string) => void
): Promise<boolean> {
  return writeQueueFor(db).run(() => {
    const item = unitKey(unit)
    db.exec("SAVEPOINT access_cache")
    try {
      const whole = isThere(db, unit)
      if (whole) {
        db.prepare(
          "DELETE FROM access_items WHERE item = ? AND version <> ?"
        ).run(item, unit.version)
        const { changes } = db
          .prepare(
            "INSERT OR IGNORE INTO access_items (item, version, made_at) VALUES (?, ?, ?)"
          )
          .run(item, unit.version, new Date().toISOString())
        const source = db.prepare(
          "INSERT INTO access_sources (sha256, item) VALUES (?, ?)"
        )
        if (Number(changes) > 0)
          for (const from of unit.ref.kind === "transaction"
            ? [paymentSource(unit.ref.transaction)]
            : unit.sources)
            source.run(from, item)
        save(item)
      }
      db.exec("RELEASE access_cache")
      return whole
    } catch (error) {
      db.exec("ROLLBACK TO access_cache")
      db.exec("RELEASE access_cache")
      throw error
    }
  })
}

export function writeTopics(
  db: DatabaseSync,
  unit: Unit,
  topics: readonly AccessTopic[],
  judged: ReadonlyMap<string, Sure>,
  modelId: string
): Promise<boolean> {
  return keep(db, unit, (item) => {
    const put = db.prepare(
      "INSERT OR REPLACE INTO access_topics (item, topic, sure) VALUES (?, ?, ?)"
    )
    for (const topic of topics) {
      const sure = judged.get(topic.id)
      if (sure !== undefined) put.run(item, topicKey(topic, modelId), sure)
    }
  })
}

export function writeSummary(
  db: DatabaseSync,
  unit: Unit,
  cap: number,
  text: string,
  hidden: HiddenFrom,
  modelId: string
): Promise<boolean> {
  return keep(db, unit, (item) => {
    db.prepare(
      "INSERT OR REPLACE INTO access_summaries (item, cap, hide, maker, text) VALUES (?, ?, ?, ?, ?)"
    ).run(item, cap, keptAs(hidden), summaryMaker(modelId, hidden), text)
  })
}

/** What the items of memories are called; each is one memory. */
const MEMORY_ITEM = unitKey({ area: "memories", id: "" })

/** Starts the id of the new part of a reply that a remote assistant hears (ADR 0026). */
export const REPLY_ID = "reply:"
const REPLY_KEY = unitKey({ area: "email", id: REPLY_ID })
/** What was made of a reply is kept this long, since the rules do not say when nobody hears it. */
const REPLIES_KEPT_MS = 86_400_000

/** Drops what was made of replies more than a day ago. */
export function dropReplies(db: DatabaseSync, now: number): Promise<void> {
  return writeQueueFor(db).run(() => {
    db.prepare(
      "DELETE FROM access_items WHERE substr(item, 1, ?) = ? AND made_at < ?"
    ).run(
      REPLY_KEY.length,
      REPLY_KEY,
      new Date(now - REPLIES_KEPT_MS).toISOString()
    )
  })
}

/**
 * The items a summary is kept of: the version it was made from, and where each is read. That is a
 * document behind it, or the memory itself, which has none. A payment is never summed up. A reply
 * is not among them: an email the owner approved opens it, not the rules these are held against.
 */
export const summarized = (
  db: DatabaseSync
): { item: string; version: string; ref: UnitRef }[] =>
  db
    .prepare(
      `SELECT i.item, i.version, min(s.sha256) AS sha256
       FROM access_items i LEFT JOIN access_sources s ON s.item = i.item
       WHERE i.item IN (SELECT item FROM access_summaries) AND substr(i.item, 1, ?) <> ?
       GROUP BY i.item`
    )
    .all(REPLY_KEY.length, REPLY_KEY)
    .map((row) => {
      const item = String(row["item"])
      return {
        item,
        version: String(row["version"]),
        ref: item.startsWith(MEMORY_ITEM)
          ? { kind: "memory", memory: item.slice(MEMORY_ITEM.length) }
          : { kind: "document", sha256: String(row["sha256"]) },
      }
    })

/** Drops the summaries of an item that none of these readers may be given. */
export async function dropSummaries(
  db: DatabaseSync,
  item: string,
  readers: readonly SummaryReader[]
): Promise<void> {
  const closed = db
    .prepare("SELECT cap, hide FROM access_summaries WHERE item = ?")
    .all(item)
    .map((row) => ({ cap: Number(row["cap"]), hide: String(row["hide"]) }))
    .filter(({ cap, hide }) => {
      const kept = hide.split(" ")
      return !readers.some(
        (reader) =>
          (!reader.line || cap === TOPIC_LINE) &&
          (reader.bare === true) === kept.includes("bare") &&
          reader.hide.every((kind) => kept.includes(kind))
      )
    })
  if (closed.length === 0) return
  await writeQueueFor(db).run(() => {
    const drop = db.prepare(
      "DELETE FROM access_summaries WHERE item = ? AND cap = ? AND hide = ?"
    )
    for (const { cap, hide } of closed) drop.run(item, cap, hide)
  })
}

/** Drops what was made from documents that are gone, and judgements of topics no longer asked. */
export function pruneAccess(
  db: DatabaseSync,
  topics: readonly AccessTopic[],
  modelId: string
): Promise<void> {
  return writeQueueFor(db).run(() => {
    db.prepare(
      `DELETE FROM access_items WHERE item IN (
         SELECT s.item FROM access_sources s JOIN documents d ON d.sha256 = s.sha256
         WHERE NOT ${LIVE_DOCUMENT_PREDICATE})`
    ).run()
    db.prepare(
      "DELETE FROM access_topics WHERE topic NOT IN (SELECT value FROM json_each(?))"
    ).run(JSON.stringify(topics.map((topic) => topicKey(topic, modelId))))
  })
}
