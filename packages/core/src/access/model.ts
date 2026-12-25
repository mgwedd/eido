import type { DatabaseSync } from "node:sqlite"
import type { InferenceQueue } from "../inference/queue"
import type { ModelClient } from "../inference/types"
import { readSummary, readTopics, writeSummary, writeTopics } from "./cache"
import { summarize, withoutHidden } from "./summary"
import type { HiddenFrom } from "./summary"
import { joinJudged, judgeTopics } from "./topics"
import type { AccessTopic, Sure } from "./topics"
import type { AccessUnit } from "./units"

// Judgements and summaries of one item, read from the cache and made only when they are missing.

/** The model on the Mac. `queue` hands every job the local client, whatever routes are signed. */
export interface AccessModel {
  queue: InferenceQueue
  modelId: string
  contextTokens: number
}

/** What names a judgement: which version of an item, and of the mail it came with. */
interface Judged extends Pick<AccessUnit, "area" | "id" | "version"> {
  within?: Judged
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

/**
 * What is stored of how sure the model is of each topic, by id. An attachment is no more open than
 * its mail, so both have to be judged for it.
 */
export function judgedUnit(
  db: DatabaseSync,
  unit: Judged,
  topics: readonly AccessTopic[],
  modelId: string
): ReadonlyMap<string, Sure> {
  const own = readTopics(db, unit, topics, modelId)
  return unit.within === undefined
    ? own
    : joinJudged(own, judgedUnit(db, unit.within, topics, modelId))
}

/** As `judgedUnit`, after asking the model for what is missing. One the map lacks it did not judge. */
export async function judgeUnit(
  asking: Asking,
  unit: AccessUnit,
  topics: readonly AccessTopic[]
): Promise<ReadonlyMap<string, Sure>> {
  const own = await judgeOne(asking, unit, topics)
  return unit.within === undefined
    ? own
    : joinJudged(own, await judgeUnit(asking, unit.within, topics))
}

async function judgeOne(
  asking: Asking,
  unit: AccessUnit,
  topics: readonly AccessTopic[]
): Promise<ReadonlyMap<string, Sure>> {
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
