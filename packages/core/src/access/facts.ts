import type { DatabaseSync } from "node:sqlite"
import type {
  AccessArea,
  AccessTopicMatches,
  GateAssistantLookFact,
} from "@eido/schemas"
import { writeQueueFor } from "../db/write-queue"
import { queuedModelClient } from "../extraction/ingest"
import type { WantedUnit } from "./ahead"
import { awaitItem, keyOf, settleItem } from "./feed"
import { judgeUnit, judgedUnit } from "./model"
import type { AccessModel } from "./model"
import type { AccessRules } from "./rules"
import type { SummaryWanted } from "./summary"
import { SENSITIVE_TOPIC, matchesOf } from "./topics"
import type { AccessTopic, Sure } from "./topics"
import type { AccessUnit, UnitReader, UnitRef } from "./units"

// What the jobs that report items to the gate share (ADR 0023): the facts it decides on, how they
// are judged in the time there is, and which version of an item was reported, for its texts.

/** How long a job may take, just inside the gate's own wait for a quick job (10 s). */
export const LOOK_DEADLINE_MS = 8_000
/** How long the gate has to ask for the texts of what was reported. */
const REPORTED_MS = 2 * 60_000
/** The gate refuses an answer over 64 KiB; this leaves room for its envelope. */
export const MAX_ANSWER_BYTES = 60 * 1024
export const DAY_MS = 86_400_000

export interface FactsDeps {
  db: DatabaseSync
  reader: UnitReader
  /** The model on the Mac; rejects when there is none or it is away. */
  model: () => Promise<AccessModel>
  /** Whether the owner's rules, as last heard, give anyone anything in an area. */
  opensArea: (area: AccessArea) => boolean
  /** Whether the owner's rules could give anyone something of this item. */
  worthJudging: (unit: AccessUnit) => boolean
  /** Items somebody just asked for whose judgement or summary was not ready. */
  wanted: (
    unit: WantedUnit,
    topics: readonly AccessTopic[],
    summary?: SummaryWanted
  ) => void
  /** The owner's words for sensitive subjects. */
  terms: () => AccessRules["terms"]
  now?: () => number
  deadlineMs?: number
}

/**
 * Whether an item was reported as changed, so that it is reported again once what it lacks is
 * ready: as news, or as one from before that counts only because it is recent.
 */
export type Followed = "news" | "backlog"

/** Where an item is that was reported. */
export interface Reported {
  ref: UnitRef
  followed?: Followed
}

export interface Facts {
  /** Drops what was reported too long ago to be asked for. */
  forget: () => void
  /** What the gate decides an item by, judged as far as `signal` lets it. */
  factOf: (
    unit: AccessUnit,
    topics: readonly AccessTopic[],
    model: AccessModel | undefined,
    signal: AbortSignal,
    followed?: Followed
  ) => Promise<GateAssistantLookFact>
  report: (unit: AccessUnit, followed?: Followed) => void
  /** What was reported under this id. */
  known: (id: string) => Reported | undefined
  /** Has an item that could not be given count as changed once more. */
  again: (unit: AccessUnit, followed: Followed) => Promise<void>
  /** Asks for what an item lacks. */
  want: (
    unit: AccessUnit,
    topics: readonly AccessTopic[],
    followed: Followed | undefined,
    summary?: SummaryWanted
  ) => Promise<void>
}

/** Who an item is from and what it is part of, as the gate is told: facts and no content. */
export const factsOf = ({
  id,
  addresses,
  others,
  senderKinds,
  within,
}: AccessUnit): Pick<
  GateAssistantLookFact,
  "id" | "addresses" | "others" | "senderKinds" | "partOf"
> => ({
  id,
  addresses: [...addresses],
  ...(others.length === 0 ? {} : { others: [...others] }),
  ...(senderKinds === undefined ? {} : { senderKinds: [...senderKinds] }),
  ...(within === undefined ? {} : { partOf: within.id }),
})

export const bytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value))

/** Runs `work` with a signal that aborts at the deadline, or when `signal` does. */
export async function within<T>(
  ms: number,
  signal: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), ms)
  try {
    return await work(AbortSignal.any([signal, timeout.signal]))
  } finally {
    clearTimeout(timer)
  }
}

/** `work`, or undefined once `signal` aborts or when it fails: the answer then goes without it. */
export function orNothing<T>(
  work: Promise<T>,
  signal: AbortSignal
): Promise<T | undefined> {
  return new Promise((resolve) => {
    const stop = (): void => resolve(undefined)
    if (signal.aborted) stop()
    signal.addEventListener("abort", stop, { once: true })
    work.then(resolve, stop)
  })
}

/** Behind the owner's own questions, and ahead of the work nobody waits for. */
export const asking = (
  db: DatabaseSync,
  model: AccessModel,
  signal: AbortSignal
) => ({
  db,
  client: queuedModelClient(model.queue, "assistant"),
  model,
  signal,
})

export function createFacts(
  deps: Pick<FactsDeps, "db" | "worthJudging" | "wanted" | "now">
): Facts {
  const { db } = deps
  const now = deps.now ?? Date.now
  const reported = new Map<string, Reported & { at: number }>()

  const want: Facts["want"] = async (unit, topics, followed, summary) => {
    const { area } = unit
    if (followed !== undefined && area !== "calendar")
      await writeQueueFor(db).run(() =>
        awaitItem(db, area, keyOf(unit), followed === "backlog")
      )
    deps.wanted(unit, topics, summary)
  }

  /** What the model says of a unit: from the cache, or asked now while there is time. */
  async function judge(
    unit: AccessUnit,
    topics: readonly AccessTopic[],
    model: AccessModel | undefined,
    signal: AbortSignal,
    followed: Followed | undefined
  ): Promise<{ matches: AccessTopicMatches; sensitive: boolean }> {
    const asked = [SENSITIVE_TOPIC, ...topics]
    if (model === undefined) {
      if (deps.worthJudging(unit)) await want(unit, asked, followed)
      return matchesOf(topics, new Map())
    }
    let judged: ReadonlyMap<string, Sure> = judgedUnit(
      db,
      unit,
      asked,
      model.modelId
    )
    if (judged.size < asked.length && deps.worthJudging(unit)) {
      judged =
        (await orNothing(
          judgeUnit(asking(db, model, signal), unit, asked),
          signal
        )) ?? judged
      if (judged.size < asked.length) await want(unit, asked, followed)
    }
    return matchesOf(topics, judged)
  }

  return {
    want,
    async again(unit, followed) {
      const { area } = unit
      if (area === "calendar") return
      await writeQueueFor(db).run(() => {
        awaitItem(db, area, keyOf(unit), followed === "backlog")
        settleItem(db, area, keyOf(unit), true)
      })
    },
    forget() {
      for (const [id, { at }] of reported)
        if (now() - at > REPORTED_MS) reported.delete(id)
    },
    async factOf(unit, topics, model, signal, followed) {
      const { matches, sensitive } = await judge(
        unit,
        topics,
        model,
        signal,
        followed
      )
      return {
        ...factsOf(unit),
        version: unit.version,
        matches,
        sensitive,
        length: unit.length,
      }
    },
    report(unit, followed) {
      const before = reported.get(unit.id)?.followed
      const as = followed === "news" ? followed : (before ?? followed)
      reported.set(unit.id, {
        ref: unit.ref,
        at: now(),
        ...(as === undefined ? {} : { followed: as }),
      })
    },
    known: (id) => reported.get(id),
  }
}
