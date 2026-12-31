import type { DatabaseSync } from "node:sqlite"
import { isApart } from "@eido/schemas"
import type {
  AccessArea,
  AccessTopicMatches,
  GateAssistantApart,
  GateAssistantLookFact,
  GateAssistantPerson,
  SensitiveWords,
} from "@eido/schemas"
import { writeQueueFor } from "../db/write-queue"
import { queuedModelClient } from "../extraction/ingest"
import type { WantedUnit } from "./ahead"
import { awaitItem, keyOf, settleItem, isFollowed } from "./feed"
import { judgeUnit, judgedUnit } from "./model"
import type { AccessModel } from "./model"
import { judgementsFor, topicsIn, unitNamesSensitive } from "./rules"
import type { AccessLayers } from "./rules"
import type { SummaryWanted } from "./summary"
import { matchesOf } from "./topics"
import type { AccessTopic, Sure } from "./topics"
import type { AccessUnit, PlacedUnit, UnitReader, UnitRef } from "./units"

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
  /** Whether the texts that are stored are those of the conversations the owner has open now. */
  textsCurrent: () => boolean
  /** Items somebody just asked for whose judgement or summary was not ready. */
  wanted: (
    unit: WantedUnit,
    topics: readonly AccessTopic[],
    summary?: SummaryWanted
  ) => void
  /** What makes a text sensitive to the owner. */
  words: () => SensitiveWords
  now?: () => number
  deadlineMs?: number
}

/** Whether anything of an area may be told now. */
export const isOpen = (
  { opensArea, textsCurrent }: Pick<FactsDeps, "opensArea" | "textsCurrent">,
  area: AccessArea
): boolean => (area !== "texts" || textsCurrent()) && opensArea(area)

/** Who asks, by which rules. */
export interface Asker {
  party: string
  layers: AccessLayers
  /** The mails of threads that the party began by stand-in (ADR 0025). */
  apart?: Apart
}
type Apart = GateAssistantApart | undefined

/** Where a version of an item is that was reported. */
export interface Reported {
  ref: UnitRef
  /** It was reported as changed, so it is reported again once what it lacks is ready. */
  followed: boolean
}

type Versioned = Pick<AccessUnit, "id" | "version">

export interface Facts {
  /** Drops what was reported too long ago to be asked for. */
  forget: () => void
  /** What was judged of an item before. */
  judged: (
    unit: PlacedUnit | AccessUnit,
    needed: readonly AccessTopic[],
    model: AccessModel | undefined
  ) => ReadonlyMap<string, Sure>
  /** What the gate is told of an item, by what is known of its topics. */
  factOf: (
    unit: AccessUnit,
    known: { matches: AccessTopicMatches; sensitive: boolean },
    apart: Apart
  ) => GateAssistantLookFact
  /** The same, judged for this party as far as `signal` lets it; `followed` as in `Reported`. */
  judge: (
    unit: AccessUnit,
    asker: Asker,
    followed: boolean,
    model: AccessModel | undefined,
    signal: AbortSignal
  ) => Promise<GateAssistantLookFact>
  /** The same, judged by these topics whoever asks: `needed` by the model, `topics` as reported. */
  judgeBy: (
    unit: AccessUnit,
    by: {
      needed: readonly AccessTopic[]
      topics: readonly AccessTopic[]
      apart?: Apart
    },
    followed: boolean,
    model: AccessModel | undefined,
    signal: AbortSignal
  ) => Promise<GateAssistantLookFact>
  report: (unit: AccessUnit, followed?: boolean) => void
  /** What was reported as this version of an item. */
  known: (item: Versioned) => Reported | undefined
  /** Has an item that could not be given listed as changed once more. */
  again: (unit: AccessUnit) => Promise<void>
  /** Asks for what an item lacks; `followed` as in `Reported`. */
  want: (
    unit: AccessUnit,
    topics: readonly AccessTopic[],
    followed: boolean,
    summary?: SummaryWanted
  ) => Promise<void>
}

/**
 * Who an item is from and what it is part of, as the gate is told: facts and no content but the
 * title, which the gate keeps to itself.
 */
export const factsOf = ({
  id,
  addresses,
  others,
  senderKinds,
  within,
  titled,
}: AccessUnit): Pick<
  GateAssistantLookFact,
  "id" | "addresses" | "others" | "senderKinds" | "partOf" | "titled"
> => ({
  id,
  addresses: [...addresses],
  ...(others.length === 0 ? {} : { others: [...others] }),
  ...(senderKinds === undefined ? {} : { senderKinds: [...senderKinds] }),
  ...(within === undefined ? {} : { partOf: within.id }),
  ...(titled === undefined ? {} : { titled }),
})

/** The most people of one item the gate is told of, and the room they may take of its answer. */
const MOST_PEOPLE = 30
const PEOPLE_BYTES = 1_500

/**
 * The people of an item, for the gate alone: it says who a stand-in stands for (ADR 0025). `only`
 * those that its first line names, where a reader gets no more than that.
 */
export function peopleOf(
  { people }: Pick<AccessUnit, "people">,
  only?: "who"
): GateAssistantPerson[] {
  let room = PEOPLE_BYTES
  return people
    .filter(({ who }) => who === true || only === undefined)
    .slice(0, MOST_PEOPLE)
    .filter((person) => {
      room -= Buffer.byteLength(JSON.stringify(person))
      return room >= 0
    })
}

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
  deps: Pick<FactsDeps, "db" | "words" | "wanted" | "now">
): Facts {
  const { db } = deps
  const now = deps.now ?? Date.now
  /**
   * By item and version, so its texts are those of the version the gate decided on. Jobs overlap,
   * and one can ask for the same texts again, so only time takes anything out of it.
   */
  const reported = new Map<string, Reported & { at: number }>()
  const versionKey = ({ id, version }: Versioned) => `${id}\0${version}`

  const judged: Facts["judged"] = (unit, needed, model) =>
    model === undefined
      ? new Map()
      : judgedUnit(db, unit, needed, model.modelId)

  const want: Facts["want"] = async (unit, topics, followed, summary) => {
    const { area } = unit
    if (followed && isFollowed(area))
      await writeQueueFor(db).run(() => awaitItem(db, area, keyOf(unit)))
    deps.wanted(unit, topics, summary)
  }

  const factOf: Facts["factOf"] = (unit, { matches, sensitive }, apart) => ({
    ...factsOf(unit),
    version: unit.version,
    matches,
    sensitive:
      sensitive ||
      // A word in the title of one of these may be of the name that a stand-in stands for. The gate
      // goes by what the party wrote there.
      (!isApart(apart, unit) && unitNamesSensitive(unit, deps.words())),
    length: unit.length,
  })

  const judgeBy: Facts["judgeBy"] = async (
    unit,
    { needed, topics, apart },
    followed,
    model,
    signal
  ) => {
    const told = (known: ReadonlyMap<string, Sure>) =>
      factOf(unit, matchesOf(topics, known), apart)
    // Nothing the model says could give them anything of it.
    if (needed.length === 0) return told(new Map())
    if (model !== undefined) {
      const found = await orNothing(
        judgeUnit(asking(db, model, signal), unit, needed),
        signal
      )
      if (found?.size === needed.length) return told(found)
    }
    // Judged for the next time somebody asks, then.
    await want(unit, needed, followed)
    return told(judged(unit, needed, model))
  }

  return {
    judged,
    factOf,
    want,
    judgeBy,
    judge(unit, { party, layers, apart }, followed, model, signal) {
      return judgeBy(
        unit,
        {
          needed: judgementsFor(layers, unit, party, 1) ?? [],
          topics: topicsIn(layers, unit.area),
          ...(apart === undefined ? {} : { apart }),
        },
        followed,
        model,
        signal
      )
    },
    async again(unit) {
      const { area } = unit
      if (!isFollowed(area)) return
      await writeQueueFor(db).run(() => {
        awaitItem(db, area, keyOf(unit))
        settleItem(db, area, keyOf(unit), true)
      })
    },
    forget() {
      for (const [key, { at }] of reported)
        if (now() - at > REPORTED_MS) reported.delete(key)
    },
    report(unit, followed = false) {
      const key = versionKey(unit)
      reported.set(key, {
        ref: unit.ref,
        at: now(),
        followed: followed || reported.get(key)?.followed === true,
      })
    },
    known: (item) => reported.get(versionKey(item)),
  }
}
