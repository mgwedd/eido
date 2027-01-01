import type { DatabaseSync } from "node:sqlite"
import { LIVE_DOCUMENT_PREDICATE } from "../index/heads"
import { InferenceError } from "../inference/errors"
import { isExtractableMime } from "./ingest"
import { EXTRACTION_SCHEMA } from "./pipeline"
import type { Extractor } from "./pipeline"
import type { ExtractionResult } from "./types"
import { PASSED_OVER_BY_FIRST_SEARCH } from "./word-search"

/**
 * What the owner sets in `EIDO_EXTRACTION_BACKFILL_CONFIG`. The backfill always reads the recent
 * documents that were not read when they came in. Reading older ones too costs the local model a
 * call or more per document, so that waits until `enabled` is true.
 */
export type ExtractionBackfillConfig = {
  /** Also reads documents that came in longer ago, back to `maxAgeDays`. */
  enabled: boolean
  /** Documents handed to the extractor per tick, failures included. */
  perTick: number
  /** With `enabled`, how many days ago a document may be dated. */
  maxAgeDays: number
}

/**
 * 5 documents every 5 minutes (at most 60 an hour, one at a time on the background lane), which is
 * what a single local model absorbs without crowding out Asks. Older documents are left alone.
 */
export const DEFAULT_BACKFILL_CONFIG: ExtractionBackfillConfig = {
  enabled: false,
  perTick: 5,
  maxAgeDays: 30,
}

/** A document that came in this many days ago or less is read whatever the setting says. */
export const RECENT_DAYS = 30
export const MAX_BACKFILL_PER_TICK = 100
export const MAX_BACKFILL_AGE_DAYS = 3650
/** How often core runs a backfill tick. */
export const BACKFILL_TICK_INTERVAL_MS = 5 * 60_000
/** A document that keeps failing is skipped for 2^failures ticks, up to this many. */
export const MAX_BACKFILL_BACKOFF_TICKS = 96

const KEYS: ReadonlySet<string> = new Set(["enabled", "perTick", "maxAgeDays"])

/**
 * Parses `EIDO_EXTRACTION_BACKFILL_CONFIG`, a JSON object with optional `enabled` (a boolean),
 * `perTick` (an integer from 1 to 100) and `maxAgeDays` (an integer from 1 to 3650). Anything
 * left out keeps its default; unknown keys are refused so a typo cannot silently leave it off.
 */
export function parseBackfillConfig(raw: string): ExtractionBackfillConfig {
  const invalid = new Error(
    `EIDO_EXTRACTION_BACKFILL_CONFIG must be a JSON object with optional enabled (true or false), perTick (an integer from 1 to ${MAX_BACKFILL_PER_TICK}) and maxAgeDays (an integer from 1 to ${MAX_BACKFILL_AGE_DAYS})`
  )
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw invalid
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw invalid
  if (!Object.keys(parsed).every((key) => KEYS.has(key))) throw invalid
  const enabled: unknown = Reflect.get(parsed, "enabled")
  const perTick: unknown = Reflect.get(parsed, "perTick")
  const maxAgeDays: unknown = Reflect.get(parsed, "maxAgeDays")
  const within = (value: unknown, max: number): value is number =>
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= max
  if (enabled !== undefined && typeof enabled !== "boolean") throw invalid
  if (perTick !== undefined && !within(perTick, MAX_BACKFILL_PER_TICK))
    throw invalid
  if (maxAgeDays !== undefined && !within(maxAgeDays, MAX_BACKFILL_AGE_DAYS))
    throw invalid
  return {
    enabled: enabled ?? DEFAULT_BACKFILL_CONFIG.enabled,
    perTick: perTick ?? DEFAULT_BACKFILL_CONFIG.perTick,
    maxAgeDays: maxAgeDays ?? DEFAULT_BACKFILL_CONFIG.maxAgeDays,
  }
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * The extractable documents still to read, newest first and at most `limit`: those that have
 * stored text and no `extractions` row, and came in since `recent` or are dated since `since`; and
 * those dated since `recent` that only the first word search has looked through. A document's date
 * is its `occurred_at` when that is ISO 8601, else the time it was ingested. An older version of a
 * file is not read once a newer one is stored. `skip` names documents to pass over (those backing
 * off after failures).
 */
export function findBackfillCandidates(
  db: DatabaseSync,
  options: {
    recent: Date
    since?: Date
    limit: number
    skip?: ReadonlySet<string>
  }
): string[] {
  const { recent, since, limit, skip } = options
  const found: string[] = []
  if (limit < 1) return found
  const rows = db
    .prepare(
      `SELECT d.sha256, d.mime,
              COALESCE(julianday(t.occurred_at), julianday(d.ingested_at)) AS dated
       FROM documents d
       JOIN document_text t ON t.sha256 = d.sha256
       -- Most of a large index came in longer ago, which this tells without a look at each row's
       -- extractions.
       WHERE (d.ingested_at >= $recent OR $since IS NOT NULL)
       -- A text is never read for a bill, and there can be very many of them.
       AND d.source <> 'messages'
       AND CASE
         WHEN NOT EXISTS (
           SELECT 1 FROM extractions e WHERE e.doc_id = d.sha256 AND e.schema = $schema
         ) THEN d.ingested_at >= $recent OR dated >= julianday($since)
         ELSE dated >= julianday($recent) AND NOT EXISTS (
           SELECT 1 FROM extractions e WHERE e.doc_id = d.sha256 AND e.schema = $schema
             AND NOT ${PASSED_OVER_BY_FIRST_SEARCH}
         )
       END
       AND ${LIVE_DOCUMENT_PREDICATE}
       ORDER BY dated DESC, d.sha256`
    )
    .iterate({
      schema: EXTRACTION_SCHEMA,
      recent: recent.toISOString(),
      since: since?.toISOString() ?? null,
    })
  for (const row of rows) {
    const sha256 = String(row["sha256"])
    if (!isExtractableMime(String(row["mime"])) || skip?.has(sha256) === true)
      continue
    found.push(sha256)
    if (found.length >= limit) break
  }
  return found
}

/** Statuses that leave no `extractions` row, so the document would be picked again. */
const LEAVES_NO_ROW: ReadonlySet<ExtractionResult["status"]> = new Set([
  "model_output_rejected",
  "refused_over_budget",
])

export type BackfillTickResult = {
  /** Documents handed to the extractor this tick. */
  attempted: number
  /** Of those, how many ended with an `extractions` row. */
  extracted: number
  /** Of those, how many failed and will be retried after a back-off. */
  failed: number
}

export type BackfillHooks = {
  onResult: (docId: string, result: ExtractionResult) => void
  /** A document that raised an error or ended without an `extractions` row. `failures` counts in a row. */
  onFailure: (docId: string, reason: string, failures: number) => void
}

export type ExtractionBackfill = {
  /**
   * Runs one tick. `getExtractor` is only called when there is a document to extract, so an idle
   * backfill never touches the model. Stops before the next document once `signal` aborts. Rejects
   * when the model is away: that ends the tick, and the document is tried again on the next one.
   */
  tick(
    getExtractor: () => Promise<Pick<Extractor, "extractDocument">>,
    signal?: AbortSignal
  ): Promise<BackfillTickResult>
}

/** The model server did not answer, or is still loading the model: no fault of the document. */
const modelIsAway = (error: unknown): boolean =>
  error instanceof InferenceError &&
  (error.kind === "unreachable" || error.status === 503)

/**
 * Finds documents that were not read and runs them through the extractor, newest first, a bounded
 * number per tick. The extractor's model calls are expected to go through the queue's
 * background lane (`queuedModelClient`), so an Ask is delayed by at most the call already
 * running. A failing document never stops the tick: the rest of its slots go to other
 * documents, and it is skipped for a growing number of ticks before it is tried again. The
 * back-off lives in memory, so a restart tries every document afresh. A model that is away counts
 * against no document, so that all are read soon after it is back, unless it answered for another
 * document just before: then this one may be what brought it down.
 */
export function createExtractionBackfill(
  db: DatabaseSync,
  config: ExtractionBackfillConfig,
  hooks: BackfillHooks,
  now: () => Date = () => new Date()
): ExtractionBackfill {
  let tickNumber = 0
  const failing = new Map<string, { failures: number; retryAtTick: number }>()
  /** The document the model was last found away on. */
  let suspect: string | undefined

  return {
    async tick(getExtractor, signal) {
      tickNumber += 1
      const aborted = (): boolean => signal?.aborted === true
      const skip = new Set<string>()
      for (const [docId, state] of failing) {
        if (state.retryAtTick > tickNumber) skip.add(docId)
      }
      const daysAgo = (days: number): Date =>
        new Date(now().getTime() - days * DAY_MS)
      const candidates = findBackfillCandidates(db, {
        recent: daysAgo(RECENT_DAYS),
        ...(config.enabled ? { since: daysAgo(config.maxAgeDays) } : {}),
        limit: config.perTick,
        skip,
      })
      const result: BackfillTickResult = {
        attempted: 0,
        extracted: 0,
        failed: 0,
      }
      if (candidates.length === 0 || aborted()) return result

      // The suspect goes last, so that it cannot keep the others from being read.
      candidates.sort((a, b) => Number(a === suspect) - Number(b === suspect))
      const extractor = await getExtractor()
      let answered = false
      const fail = (docId: string, reason: string): void => {
        const failures = (failing.get(docId)?.failures ?? 0) + 1
        failing.set(docId, {
          failures,
          retryAtTick:
            tickNumber + Math.min(2 ** failures, MAX_BACKFILL_BACKOFF_TICKS),
        })
        result.failed += 1
        hooks.onFailure(docId, reason, failures)
      }
      for (const docId of candidates) {
        if (aborted()) break
        result.attempted += 1
        try {
          const extraction = await extractor.extractDocument(docId, {
            again: true,
            ...(signal === undefined ? {} : { signal }),
          })
          answered ||=
            extraction.passagesRead > 0 ||
            extraction.status === "model_output_rejected"
          if (LEAVES_NO_ROW.has(extraction.status)) {
            fail(docId, extraction.status)
            continue
          }
          failing.delete(docId)
          result.extracted += 1
          hooks.onResult(docId, extraction)
        } catch (error) {
          // An abort ends the tick; the document is not at fault.
          if (aborted()) {
            result.attempted -= 1
            break
          }
          if (modelIsAway(error) && !answered) {
            suspect = docId
            throw error
          }
          answered = false
          fail(docId, error instanceof Error ? error.message : "unknown error")
        }
      }
      return result
    },
  }
}
