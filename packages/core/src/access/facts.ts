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

/** What was reported of an item, so its texts are those of the version that was judged. */
export interface Reported {
  ref: UnitRef
  version: string
  /** Another job was told of another version just before, so nobody can say which was decided on. */
  changed: boolean
  /** It was reported as changed, so it is reported again once what it lacks is ready. */
  followed: boolean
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
    followed?: boolean
  ) => Promise<GateAssistantLookFact>
  report: (unit: AccessUnit, followed?: boolean) => void
  /** What was reported under this id. */
  known: (id: string) => Reported | undefined
  /** The same, given out as often as it was reported: two jobs can be about one item at a time. */
  take: (id: string) => Reported | undefined
  /** Has an item that could not be given count as changed once more. */
  again: (unit: AccessUnit) => Promise<void>
  /** Asks for what an item lacks; `followed` as in `Reported`. */
  want: (
    unit: AccessUnit,
    topics: readonly AccessTopic[],
    followed: boolean,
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
  const reported = new Map<
    string,
    Omit<Reported, "changed"> & {
      /** When each job was told of it that has not asked for its texts, oldest first. */
      at: number[]
      /** When a job was last told of another version. */
      otherAt: number | undefined
    }
  >()

  /** Drops the jobs that were told of it too long ago to ask, and the item with the last one. */
  const current = (id: string) => {
    const found = reported.get(id)
    if (found === undefined) return undefined
    found.at = found.at.filter((at) => now() - at <= REPORTED_MS)
    if (found.at.length > 0) return found
    reported.delete(id)
    return undefined
  }

  const want: Facts["want"] = async (unit, topics, followed, summary) => {
    const { area } = unit
    if (followed && area !== "calendar")
      await writeQueueFor(db).run(() => awaitItem(db, area, keyOf(unit)))
    deps.wanted(unit, topics, summary)
  }

  /** What the model says of a unit: from the cache, or asked now while there is time. */
  async function judge(
    unit: AccessUnit,
    topics: readonly AccessTopic[],
    model: AccessModel | undefined,
    signal: AbortSignal,
    followed: boolean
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

  const known: Facts["known"] = (id) => {
    const found = current(id)
    if (found === undefined) return undefined
    const { ref, version, followed, otherAt } = found
    return {
      ref,
      version,
      followed,
      changed: otherAt !== undefined && now() - otherAt <= REPORTED_MS,
    }
  }

  return {
    want,
    async again(unit) {
      const { area } = unit
      if (area === "calendar") return
      await writeQueueFor(db).run(() => {
        awaitItem(db, area, keyOf(unit))
        settleItem(db, area, keyOf(unit), true)
      })
    },
    forget() {
      for (const id of [...reported.keys()]) current(id)
    },
    async factOf(unit, topics, model, signal, followed = false) {
      const { matches, sensitive } = await judge(
        unit,
        topics,
        model,
        signal,
        followed
      )
      return {
        ...factsOf(unit),
        matches,
        sensitive,
        length: unit.length,
      }
    },
    report(unit, followed = false) {
      const before = current(unit.id)
      reported.set(unit.id, {
        ref: unit.ref,
        version: unit.version,
        at: [...(before?.at ?? []), now()],
        otherAt:
          before === undefined || before.version === unit.version
            ? before?.otherAt
            : before.at.at(-1),
        followed: followed || before?.followed === true,
      })
    },
    known,
    take(id) {
      const taken = known(id)
      const found = reported.get(id)
      // Which of the jobs asks is not known. The newest goes, so one that never asks ends in time.
      found?.at.pop()
      if (found?.at.length === 0) reported.delete(id)
      return taken
    },
  }
}
