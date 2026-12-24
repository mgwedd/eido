import type { DatabaseSync } from "node:sqlite"
import type { InferenceQueue } from "../inference/queue"
import type { ModelClient } from "../inference/types"
import { readSummary, readTopics, writeSummary, writeTopics } from "./cache"
import { summarize, withoutHidden } from "./summary"
import type { HiddenFrom } from "./summary"
import { judgeTopics } from "./topics"
import type { AccessTopic } from "./topics"
import type { AccessUnit } from "./units"

// Judgements and summaries of one item, read from the cache and made only when they are missing.

/** The model on the Mac. `queue` hands every job the local client, whatever routes are signed. */
export interface AccessModel {
  queue: InferenceQueue
  modelId: string
  contextTokens: number
}

/** How a caller reaches the model: the client of the job it is in. */
interface Asking {
  db: DatabaseSync
  client: ModelClient
  model: Pick<AccessModel, "modelId" | "contextTokens">
  signal?: AbortSignal
}

const limits = ({ model, signal }: Asking) => ({
  contextTokens: model.contextTokens,
  ...(signal === undefined ? {} : { signal }),
})

/** How sure the model is of each topic, by id. One the map lacks could not be judged. */
export async function judgeUnit(
  asking: Asking,
  unit: AccessUnit,
  topics: readonly AccessTopic[]
): Promise<ReadonlyMap<string, number>> {
  const { db, client, model } = asking
  const known = readTopics(db, unit, topics, model.modelId)
  const missing = topics.filter(({ id }) => !known.has(id))
  if (missing.length === 0) return known
  const judged = await judgeTopics(client, unit, missing, limits(asking))
  if (judged.size > 0)
    await writeTopics(db, unit, missing, judged, model.modelId)
  return new Map([...known, ...judged])
}

/**
 * A summary in at most `length` characters for a reader this is hidden from, or undefined when the
 * model gave none to use.
 */
export async function summarizeUnit(
  asking: Asking,
  unit: AccessUnit,
  length: number,
  hidden: HiddenFrom
): Promise<string | undefined> {
  const { db, client, model } = asking
  const stored = readSummary(db, unit, length, hidden, model.modelId)
  if (stored?.cap === length) return stored.text
  const text = await summarize(
    client,
    withoutHidden(unit, hidden),
    length,
    limits(asking)
  )
  if (text !== undefined)
    await writeSummary(db, unit, length, text, hidden, model.modelId)
  return text
}
