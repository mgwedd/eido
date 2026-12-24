import type { DatabaseSync } from "node:sqlite"
import { writeQueueFor } from "../db/write-queue"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import { TOPIC_LINE, hideKey, summaryMaker } from "./summary"
import type { HiddenFrom } from "./summary"
import { topicKey } from "./topics"
import type { AccessTopic } from "./topics"
import { unitKey } from "./units"
import type { AccessUnit } from "./units"

// What the model on the Mac made of an item, kept beside the index (ADR 0023). A read names the
// item's version and the topic's definition, so neither an older text nor an older definition is
// ever answered for.

type Unit = Pick<AccessUnit, "area" | "id" | "version" | "sources">

/** How sure the model was of each of these topics, by topic id. One it lacks was not judged. */
export function readTopics(
  db: DatabaseSync,
  unit: Unit,
  topics: readonly AccessTopic[],
  modelId: string
): Map<string, number> {
  const stored = new Map(
    db
      .prepare(
        `SELECT t.topic, t.sure FROM access_topics t JOIN access_items i ON i.item = t.item
         WHERE i.item = ? AND i.version = ?`
      )
      .all(unitKey(unit), unit.version)
      .map((row) => [String(row["topic"]), Number(row["sure"])] as const)
  )
  const found = new Map<string, number>()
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
      hideKey(hidden.hide),
      summaryMaker(modelId, hidden),
      length,
      length
    )
  return row === undefined
    ? undefined
    : { cap: Number(row["cap"]), text: String(row["text"]) }
}

/**
 * Runs `save` with the item's row at this version, dropping what an older version left. Nothing is
 * kept when a document behind the item went away meanwhile: a text the owner unsent while the
 * model was reading it must not come back as a summary.
 */
function keep(
  db: DatabaseSync,
  unit: Unit,
  save: (item: string) => void
): Promise<boolean> {
  return writeQueueFor(db).run(() => {
    const item = unitKey(unit)
    const live = db.prepare(
      `SELECT 1 FROM documents d JOIN document_text t ON t.sha256 = d.sha256
       WHERE d.sha256 = ? AND ${LIVE_DOCUMENT_PREDICATE}`
    )
    db.exec("SAVEPOINT access_cache")
    try {
      const whole = unit.sources.every(
        (sha256) => live.get(sha256) !== undefined
      )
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
          for (const sha256 of unit.sources) source.run(sha256, item)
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
  judged: ReadonlyMap<string, number>,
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
    ).run(item, cap, hideKey(hidden.hide), summaryMaker(modelId, hidden), text)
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
