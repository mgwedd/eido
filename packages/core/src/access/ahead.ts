import type { DatabaseSync } from "node:sqlite"
import type { AssistantWorkAccess } from "@eido/gate"
import { ACCESS_AREAS } from "@eido/schemas"
import type { AccessArea, SensitiveWords } from "@eido/schemas"
import { queuedModelClient } from "../extraction/ingest"
import { SENSITIVE_TERMS } from "../propose/sensitivity"
import { writeQueueFor } from "../db/write-queue"
import {
  dropReplies,
  dropSummaries,
  pruneAccess,
  readSummary,
  summarized,
} from "./cache"
import { awaitedItems, keyOf, placeOf, settleItem } from "./feed"
import { listedOn } from "./listed"
import type { Listed } from "./listed"
import { judgeUnit, judgedUnit, summarizeUnit } from "./model"
import type { AccessModel } from "./model"
import {
  opensArea,
  opensItem,
  preparationFor,
  summariesOpen,
  summaryKey,
  topicsIn,
  unitNamesSensitive,
} from "./rules"
import type { AccessLayers } from "./rules"
import { SENSITIVE_TOPIC, matchesOf } from "./topics"
import type { AccessTopic, Sure } from "./topics"
import type { SummaryWanted } from "./summary"
import { breathe } from "./text"
import { unitKey } from "./units"
import type { AccessUnit, UnitReader, UnitRef } from "./units"

// Judges and sums up recent items before anyone asks (ADR 0023), so a remote agent's question does
// not wait for the model. Only what the owner's rules could give to someone is worth the model's
// time. Every call takes the queue's background lane, one at a time, so the owner's own questions
// and the agents' go first, and a run ends after a few items.

/** How far back items are prepared. Older ones are judged when somebody asks. */
const AHEAD_DAYS = 30
/** Items one run may ask the model about. The rest wait for the next run. */
export const ITEMS_PER_RUN = 20
export const AHEAD_TICK_INTERVAL_MS = 5 * 60_000
/** Items looked at in each area to find those, of what the rules open to someone. */
const LISTED = 400
/** An item the model gives nothing usable for is left alone this long, twice as long each time. */
const RETRY_MS = 30 * 60_000
const MAX_RETRY_MS = 24 * 60 * 60_000
/** Items people wait for, kept until a run gets to them. */
const MAX_WANTED = 200
const DAY_MS = 86_400_000

/** The areas read from the index. The gate reads to-dos and events itself, item by item. */
const AREAS: readonly AccessArea[] = ACCESS_AREAS.filter(
  (area) => area !== "calendar" && area !== "todos"
)

export interface AheadDeps {
  db: DatabaseSync
  reader: UnitReader
  /** Rejects while the model is away. Absent: none is configured, so nothing is prepared. */
  model?: () => Promise<AccessModel>
  log: (event: string, fields: Record<string, string>) => void
  now?: () => number
}

/** An item to prepare, by where it is stored. */
export type WantedUnit = Pick<AccessUnit, "area" | "id" | "ref">

interface Wanted {
  area: AccessArea
  ref: UnitRef
  topics: readonly AccessTopic[]
  summaries: ReadonlyMap<string, SummaryWanted>
}

export interface Ahead {
  /** The rules a poll or a job carried. A change starts a run. */
  learn: (access: AssistantWorkAccess | { layers: AccessLayers }) => void
  /**
   * What makes a text sensitive to the owner: as the gate said, and before it did the words eido
   * ships with.
   */
  words: () => SensitiveWords
  /** The people on an item whose names the rules let everyone see. Before any came, nobody. */
  listed: (unit: AccessUnit) => Listed
  /** Whether the rules give anyone anything in an area. Before any came, they give nothing. */
  opensArea: (area: AccessArea) => boolean
  /** Puts an item first: somebody asked for it and it was not ready. */
  want: (
    unit: WantedUnit,
    topics: readonly AccessTopic[],
    summary?: SummaryWanted
  ) => void
  /** Starts a run, or asks for one more after the one going on. */
  schedule: () => void
  stop: () => Promise<void>
}

export function createAhead(deps: AheadDeps): Ahead {
  const { db, reader, log } = deps
  const now = deps.now ?? Date.now
  const abort = new AbortController()
  const { signal } = abort
  const wanted = new Map<string, Wanted>()
  /** What was asked of an item and the model gave nothing for: tried again when it is due. */
  const lacking = new Map<string, Wanted>()
  const failing = new Map<string, { failures: number; retryAt: number }>()
  /** Files and mails with everything ready under these rules. Only who their sender is changes. */
  const done = new Set<string>()
  let doneBy = ""
  let layers: AccessLayers | undefined
  let words: SensitiveWords = { terms: SENSITIVE_TERMS, flags: [] }
  let known = ""
  let running: Promise<void> | undefined
  let again = false
  let dropping: Promise<void> = Promise.resolve()
  /** The model last heard of, by whose judgements a summary may have to go. */
  let modelId: string | undefined

  const listed = (unit: AccessUnit): Listed => listedOn(layers ?? [], unit)

  /** Prepares one item: whether the model was asked, and whether nothing is missing now. */
  async function prepare(
    unit: AccessUnit,
    first: Wanted | undefined,
    model: AccessModel
  ): Promise<{ asked: boolean; whole: boolean }> {
    const plan = layers === undefined ? undefined : preparationFor(layers, unit)
    const topics = new Map(
      [...(plan?.topics ?? []), ...(first?.topics ?? [])].map(
        (topic) => [topic.id, topic] as const
      )
    )
    const asked = [...topics.values()]
    const key = `${unitKey(unit)}\0${unit.version}`
    const missing = (judged: ReadonlyMap<string, Sure>): boolean =>
      judged.size < asked.length
    let judged: ReadonlyMap<string, Sure> = judgedUnit(
      db,
      unit,
      asked,
      model.modelId
    )
    const summariesNow = (): SummaryWanted[] => {
      const { matches, sensitive } = matchesOf(plan?.topics ?? [], judged)
      const wantedNow = new Map(first?.summaries)
      const secret = sensitive || unitNamesSensitive(unit, words)
      for (const one of plan?.summaries(matches, secret) ?? [])
        wantedNow.set(summaryKey(one), one)
      return [...wantedNow.values()]
    }
    const hidden = { ...words, listed: listed(unit) }
    const unwritten = (): SummaryWanted[] =>
      unit.text === ""
        ? []
        : summariesNow().filter(
            ({ length, ...from }) =>
              readSummary(
                db,
                unit,
                length,
                { ...from, ...hidden },
                model.modelId
              )?.cap !== length
          )
    if (!missing(judged) && unwritten().length === 0)
      return { asked: false, whole: true }
    if ((failing.get(key)?.retryAt ?? 0) > now())
      return { asked: false, whole: false }

    const client = queuedModelClient(model.queue, "background")
    const asking = { db, client, model, signal }
    let whole = true
    if (missing(judged)) {
      judged = await judgeUnit(asking, unit, asked)
      whole = !missing(judged)
    }
    for (const { length, ...from } of unwritten()) {
      await breathe()
      whole =
        (await summarizeUnit(asking, unit, length, { ...from, ...hidden })) !==
          undefined && whole
    }
    if (whole) failing.delete(key)
    else {
      const failures = (failing.get(key)?.failures ?? 0) + 1
      failing.set(key, {
        failures,
        retryAt: now() + Math.min(RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS),
      })
    }
    return { asked: true, whole }
  }

  function want(
    unit: WantedUnit,
    topics: readonly AccessTopic[],
    summary?: SummaryWanted
  ): void {
    const key = unitKey(unit)
    const before = wanted.get(key)
    if (before === undefined && wanted.size >= MAX_WANTED) return
    wanted.set(key, {
      area: unit.area,
      ref: unit.ref,
      topics: [
        ...new Map(
          [...(before?.topics ?? []), ...topics].map(
            (topic) => [topic.id, topic] as const
          )
        ).values(),
      ],
      summaries: new Map([
        ...(before?.summaries ?? []),
        ...(summary === undefined
          ? []
          : [[summaryKey(summary), summary] as const]),
      ]),
    })
  }

  /**
   * Deletes every summary that the rules give to nobody any more, item by item, whether or not the
   * model is there. Where only a judgement could tell, it is asked for first.
   */
  async function dropNow(judge: boolean): Promise<void> {
    await dropReplies(db, now())
    const rules = layers
    if (rules === undefined) return
    for (const { item, version, sha256 } of summarized(db)) {
      await breathe()
      const unit = reader.placed({ kind: "document", sha256 })
      const open =
        unit === undefined || unit.version !== version
          ? { to: [], missing: [] }
          : summariesOpen(rules, words, unit, (topics) =>
              modelId === undefined
                ? new Map()
                : judgedUnit(db, unit, topics, modelId)
            )
      if (
        unit !== undefined &&
        open.missing.length > 0 &&
        deps.model !== undefined
      ) {
        if (judge) want(unit, open.missing)
        continue
      }
      await dropSummaries(db, item, open.to)
    }
  }

  function dropClosed(judge = false): Promise<void> {
    dropping = dropping
      .then(() => dropNow(judge))
      .catch((error: unknown) => {
        log("access_summaries_kept", {
          reason: error instanceof Error ? error.message : "unknown error",
        })
      })
    return dropping
  }

  /** A caller that was given the item as it was gets it again with what was made. */
  async function settle(unit: AccessUnit): Promise<void> {
    const { area } = unit
    if (area !== "calendar")
      await writeQueueFor(db).run(() => settleItem(db, area, keyOf(unit), true))
  }

  async function run(): Promise<void> {
    // Again before each run: one may have been written while the rules changed.
    await dropClosed(modelId !== undefined)
    if (deps.model === undefined) return
    if (layers === undefined && wanted.size === 0) return
    const rules = layers
    const model = await deps.model()
    if (modelId !== model.modelId) {
      modelId = model.modelId
      await dropClosed(true)
    }
    const by = JSON.stringify([model.modelId, known, reader.senders.stamp()])
    if (doneBy !== by) done.clear()
    doneBy = by
    let asked = 0
    /** Prepares what is at a place. False once this run has asked the model often enough. */
    const next = async (ref: UnitRef, first?: Wanted): Promise<boolean> => {
      await breathe()
      signal.throwIfAborted()
      const unit = reader.read(ref)
      if (unit === undefined) return true
      await breathe()
      const key = unitKey(unit)
      const wants = first ?? lacking.get(key)
      const { asked: used, whole } = await prepare(unit, wants, model)
      if (used) asked += 1
      if (whole) {
        lacking.delete(key)
        await settle(unit)
        if (ref.kind === "document") done.add(ref.sha256)
      } else if (wants !== undefined && lacking.size < MAX_WANTED)
        lacking.set(key, wants)
      return asked < ITEMS_PER_RUN
    }
    for (const [key, first] of [...wanted]) {
      wanted.delete(key)
      // Closed since somebody asked for it.
      if (rules === undefined || !opensArea(rules, first.area)) continue
      if (!(await next(first.ref, first))) break
    }
    // What an earlier core promised too: a caller still waits for these.
    for (const { area, key } of awaitedItems(db)) {
      if (asked >= ITEMS_PER_RUN) break
      const ref = placeOf(db, area, key)
      if (ref !== undefined && reader.placed(ref) !== undefined) await next(ref)
      else await writeQueueFor(db).run(() => settleItem(db, area, key, false))
    }
    if (rules !== undefined) {
      // An area closed to everyone is not looked in at all.
      for (const area of AREAS.filter((one) => opensArea(rules, one))) {
        let listed = 0
        for (const ref of reader.refs({
          area,
          since: new Date(now() - AHEAD_DAYS * DAY_MS),
        })) {
          if (asked >= ITEMS_PER_RUN || listed >= LISTED) break
          if (ref.kind === "document" && done.has(ref.sha256)) {
            listed += 1
            continue
          }
          // What nobody can be given takes no room from the rest, and its text is not read.
          await breathe()
          signal.throwIfAborted()
          const placed = reader.placed(ref)
          if (placed === undefined || !opensItem(rules, placed)) continue
          listed += 1
          await next(ref)
        }
      }
      await pruneAccess(
        db,
        [SENSITIVE_TOPIC, ...AREAS.flatMap((area) => topicsIn(rules, area))],
        model.modelId
      )
    }
    // Something may have been judged to be about a topic that is closed.
    if (asked > 0) await dropClosed()
    if (wanted.size > 0) again = true
    if (asked > 0) log("access_prepared", { items: String(asked) })
  }

  async function loop(): Promise<void> {
    do {
      again = false
      try {
        await run()
      } catch (error) {
        if (signal.aborted) break
        log("access_preparation_failed", {
          reason: error instanceof Error ? error.message : "unknown error",
        })
      }
    } while (again)
    running = undefined
  }

  function schedule(): void {
    if (signal.aborted) return
    if (running === undefined) running = loop()
    else again = true
  }

  return {
    learn(access) {
      if ("terms" in access)
        words = {
          terms: Object.fromEntries(
            access.terms.map((one) => [one.subject, one.words])
          ),
          flags: access.patterns ?? [],
        }
      const told = JSON.stringify([access.layers, words])
      if (told === known) return
      known = told
      layers = access.layers
      void dropClosed()
      schedule()
    },
    words: () => words,
    listed,
    opensArea: (area) => layers !== undefined && opensArea(layers, area),
    want(unit, topics, summary) {
      want(unit, topics, summary)
      schedule()
    },
    schedule,
    stop: async () => {
      abort.abort()
      await running
      await dropping
    },
  }
}
