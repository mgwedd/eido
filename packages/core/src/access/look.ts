import type { DatabaseSync } from "node:sqlite"
import type {
  AccessArea,
  AccessTopicMatches,
  GateAssistantLookFacts,
  GateAssistantLookFound,
  GateAssistantLookTexts,
  GateAssistantWorkPoll,
} from "@eido/schemas"
import {
  searchWords,
  seeZone,
  summaryCap,
  viewHolds,
  viewItem,
} from "@eido/schemas"
import { queuedModelClient } from "../extraction/ingest"
import type { WantedUnit } from "./ahead"
import { readSummary, readTopics } from "./cache"
import { factsOf } from "./facts"
import { judgeUnit, judgedUnit, summarizeUnit } from "./model"
import type { AccessModel } from "./model"
import type { AccessRules } from "./rules"
import { TOPIC_LINE, summaryLength } from "./summary"
import type { SummaryWanted } from "./summary"
import { breathe, cutToWords } from "./text"
import { SENSITIVE_TOPIC, isSensitive, matchesOf } from "./topics"
import type { AccessTopic, Sure } from "./topics"
import type { AccessUnit, UnitReader, UnitRef } from "./units"

// Core's answers to the gate's `look` and `look_texts` jobs (ADR 0023). The first says which items
// a remote agent's request matches, as facts and never content; the gate decides on each, and the
// second gives it only the parts it let through. The gate's caller waits, so both answer within
// their time whatever the model is doing: what was not judged is said to be unjudged, and a summary
// that is not written yet is said to come later. For a search, `look_find` says in between which of
// the items the words are found in, going by what the reader is given of each and nothing else.

type Job = GateAssistantWorkPoll["jobs"][number]["job"]
type LookJob = Extract<Job, { kind: "look" }>
type LookFindJob = Extract<Job, { kind: "look_find" }>
type LookTextsJob = Extract<Job, { kind: "look_texts" }>
type Fact = GateAssistantLookFacts["items"][number]
type Text = GateAssistantLookTexts["items"][number]

/** How long either job may take, just inside the gate's own wait for a quick job (10 s). */
export const LOOK_DEADLINE_MS = 8_000
/** How long the gate has to ask for the texts of what a look reported. */
const REPORTED_MS = 2 * 60_000
/** The gate refuses an answer over 64 KiB; this leaves room for its envelope. */
export const MAX_ANSWER_BYTES = 60 * 1024
const MAX_TEXT_CHARS = 40_000
const DAY_MS = 86_400_000
/** Summaries one search has written later, for items it could match by nothing else. */
const MOST_WANTED = 10
/** How long the list of threads waits to hear which model there is. */
const MODEL_WAIT_MS = 2_000

export interface LookDeps {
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

export interface Look {
  /**
   * Whether the thread a mail is in counts as sensitive, from what was judged before: so it does
   * when any of its mails does, or was not judged yet. Those are judged next.
   */
  sensitive: (signal: AbortSignal) => Promise<(mail: string) => boolean>
  look: (job: LookJob, signal: AbortSignal) => Promise<GateAssistantLookFacts>
  find: (
    job: LookFindJob,
    signal: AbortSignal
  ) => Promise<GateAssistantLookFound>
  texts: (
    job: LookTextsJob,
    signal: AbortSignal
  ) => Promise<GateAssistantLookTexts>
}

/** What a look reported of an item, so its texts are those of the version that was judged. */
interface Reported {
  ref: UnitRef
  version: string
  at: number
  /** Another look saw another version meanwhile, so nobody can say which one was decided on. */
  changed: boolean
}

const bytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value))

/** Runs `work` with a signal that aborts at the deadline, or when `signal` does. */
async function within<T>(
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
function orNothing<T>(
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

export function createLook(deps: LookDeps): Look {
  const { db, reader } = deps
  const now = deps.now ?? Date.now
  const deadlineMs = deps.deadlineMs ?? LOOK_DEADLINE_MS
  const reported = new Map<string, Reported>()

  function report(unit: AccessUnit): void {
    const before = reported.get(unit.id)
    reported.set(unit.id, {
      ref: unit.ref,
      version: unit.version,
      at: now(),
      changed:
        before !== undefined &&
        (before.changed || before.version !== unit.version),
    })
  }

  function forget(): void {
    for (const [id, { at }] of reported)
      if (now() - at > REPORTED_MS) reported.delete(id)
  }

  /** Behind the owner's own questions, and ahead of the work nobody waits for. */
  const asking = (model: AccessModel, signal: AbortSignal) => ({
    db,
    client: queuedModelClient(model.queue, "assistant"),
    model,
    signal,
  })

  /** What the model says of a unit: from the cache, or asked now while there is time. */
  async function judge(
    unit: AccessUnit,
    topics: readonly AccessTopic[],
    model: AccessModel | undefined,
    signal: AbortSignal
  ): Promise<{ matches: AccessTopicMatches; sensitive: boolean }> {
    const asked = [SENSITIVE_TOPIC, ...topics]
    if (model === undefined) {
      if (deps.worthJudging(unit)) deps.wanted(unit, asked)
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
          judgeUnit(asking(model, signal), unit, asked),
          signal
        )) ?? judged
      if (judged.size < asked.length) deps.wanted(unit, asked)
    }
    return matchesOf(topics, judged)
  }

  async function summary(
    unit: AccessUnit,
    wanted: SummaryWanted,
    model: AccessModel | undefined,
    signal: AbortSignal
  ): Promise<string | undefined> {
    const { length, hide } = wanted
    const hidden = { hide, terms: deps.terms() }
    // A transaction is one line already, written by code.
    if (unit.area === "money") return cutToWords(unit.text, length)
    const stored =
      model === undefined
        ? undefined
        : readSummary(db, unit, length, hidden, model.modelId)
    if (stored?.cap === length) return stored.text
    const made =
      model === undefined
        ? undefined
        : await orNothing(
            summarizeUnit(asking(model, signal), unit, length, hidden),
            signal
          )
    if (made === undefined) deps.wanted(unit, [], wanted)
    // A shorter one is within what the reader may have, and better than none.
    return made ?? stored?.text
  }

  async function textOf(
    asked: LookTextsJob["items"][number],
    unit: AccessUnit,
    model: AccessModel | undefined,
    signal: AbortSignal
  ): Promise<Text> {
    const { part, cap, hide } = asked
    const text: Text = {
      id: unit.id,
      names: [...unit.names],
      ...(unit.who === undefined ? {} : { who: unit.who }),
      ...(unit.when === undefined ? {} : { when: unit.when.slice(0, 40) }),
    }
    if (part === "who") return text
    if (unit.about !== undefined) text.about = unit.about
    if (part === "about") {
      if (unit.about !== undefined || unit.text === "") return text
      const line = await summary(
        unit,
        { length: TOPIC_LINE, hide },
        model,
        signal
      )
      return line === undefined
        ? { ...text, later: true }
        : { ...text, about: line }
    }
    text.length = unit.length
    if (part === "every")
      return { ...text, text: cutToWords(unit.text, MAX_TEXT_CHARS) }
    const length = summaryLength(cap)
    if (length === 0 || unit.text === "") return text
    const made = await summary(unit, { length, hide }, model, signal)
    return made === undefined
      ? { ...text, later: true }
      : { ...text, summary: made }
  }

  /**
   * How many of a search's words a reader finds in what they are given of an item. A summary counts
   * only when it is written: writing one for every item a search might match would take minutes.
   */
  function wordsIn(
    unit: AccessUnit,
    { see, hide }: Pick<LookFindJob["items"][number], "see" | "hide">,
    words: readonly string[],
    model: AccessModel | undefined
  ): { held: number; unwritten?: SummaryWanted } {
    const terms = deps.terms()
    const zone = seeZone(see)
    const length =
      zone === "summary"
        ? summaryLength(summaryCap(see, unit.length))
        : zone === "about" && unit.about === undefined
          ? TOPIC_LINE
          : 0
    const written =
      length === 0
        ? undefined
        : unit.area === "money"
          ? cutToWords(unit.text, length)
          : model === undefined
            ? undefined
            : readSummary(db, unit, length, { hide, terms }, model.modelId)
                ?.text
    const view = viewItem(
      {
        id: unit.id,
        names: unit.names,
        length: unit.length,
        ...(unit.who === undefined ? {} : { who: unit.who }),
        ...(unit.about !== undefined
          ? { about: unit.about }
          : zone === "about" && written !== undefined
            ? { about: written }
            : {}),
        ...(zone === "every"
          ? { text: cutToWords(unit.text, MAX_TEXT_CHARS) }
          : {}),
        ...(zone === "summary" && written !== undefined
          ? { summary: written }
          : {}),
      },
      { see, hide },
      terms
    )
    return {
      held: view === undefined || view === "count" ? 0 : viewHolds(view, words),
      ...(length > 0 && written === undefined && unit.text !== ""
        ? { unwritten: { length, hide } }
        : {}),
    }
  }

  /** Cuts the longest texts until the whole answer is one the gate reads. */
  function fitted(items: Text[]): Text[] {
    let room =
      MAX_ANSWER_BYTES - bytes(items.map((item) => ({ ...item, text: "" })))
    const long = items
      .filter((item) => item.text !== undefined)
      .sort((a, b) => bytes(a.text) - bytes(b.text))
    for (const [i, item] of long.entries()) {
      const share = Math.max(0, Math.floor(room / (long.length - i)))
      let text = item.text ?? ""
      while (bytes(text) > share && text !== "")
        text = cutToWords(
          text,
          Math.min(
            text.length - 1,
            Math.floor((text.length * share) / bytes(text))
          )
        )
      item.text = text
      room -= bytes(text)
    }
    return items
  }

  return {
    async sensitive(signal) {
      const model = await within(MODEL_WAIT_MS, signal, (deadline) =>
        orNothing(deps.model(), deadline)
      )
      return (mail) => {
        const judged = reader.threadOf(mail).map((unit) => {
          const found =
            model === undefined
              ? new Map()
              : readTopics(db, unit, [SENSITIVE_TOPIC], model.modelId)
          if (found.size === 0) deps.wanted(unit, [SENSITIVE_TOPIC])
          return isSensitive(found)
        })
        return judged.length === 0 || judged.includes(true)
      }
    },
    look: (job, signal) =>
      within(deadlineMs, signal, async (deadline) => {
        forget()
        // The gate asks only about what is open. A mistake there must not get the owner's texts.
        if (!deps.opensArea(job.area)) return { items: [], more: false }
        const { units, more } = reader.list({
          area: job.area,
          since: new Date(now() - job.days * DAY_MS),
          limit: job.limit,
          ...(job.skip === undefined ? {} : { skip: job.skip }),
          ...(job.about === undefined ? {} : { about: job.about }),
        })
        const model =
          units.length === 0
            ? undefined
            : await orNothing(deps.model(), deadline)
        const items: Fact[] = []
        let size = 0
        for (const unit of units) {
          await breathe()
          const { matches, sensitive } = await judge(
            unit,
            job.topics,
            model,
            deadline
          )
          const fact: Fact = {
            ...factsOf(unit),
            matches,
            sensitive,
            length: unit.length,
          }
          size += bytes(fact) + 1
          if (size > MAX_ANSWER_BYTES) return { items, more: true }
          items.push(fact)
          report(unit)
        }
        signal.throwIfAborted()
        return { items, more }
      }),
    find: (job, signal) =>
      within(deadlineMs, signal, async (deadline) => {
        forget()
        const words = searchWords(job.about)
        const model = await orNothing(deps.model(), deadline)
        const items: GateAssistantLookFound["items"] = []
        let wanted = 0
        for (const asked of job.items) {
          await breathe()
          const known = reported.get(asked.id)
          const unit = known === undefined ? undefined : reader.read(known.ref)
          if (known === undefined || unit === undefined) continue
          if (!deps.opensArea(unit.area) || known.changed) continue
          if (unit.version !== known.version) continue
          const { held, unwritten } = wordsIn(unit, asked, words, model)
          if (held > 0) items.push({ id: unit.id, words: held })
          else if (unwritten !== undefined && wanted++ < MOST_WANTED)
            deps.wanted(unit, [], unwritten)
        }
        signal.throwIfAborted()
        return { items }
      }),
    texts: (job, signal) =>
      within(deadlineMs, signal, async (deadline) => {
        forget()
        const model = job.items.some(
          ({ part }) => part === "summary" || part === "about"
        )
          ? await orNothing(deps.model(), deadline)
          : undefined
        const items: Text[] = []
        const given = new Map<string, AccessUnit>()
        for (const asked of job.items) {
          await breathe()
          const known = reported.get(asked.id)
          const unit = known === undefined ? undefined : reader.read(known.ref)
          reported.delete(asked.id)
          // Not reported, or gone since: there is nothing to say about it.
          if (known === undefined || unit === undefined) continue
          // Closed since it was reported.
          if (!deps.opensArea(unit.area)) continue
          // Something else than what the gate decided on. The next look judges it as it is now.
          if (known.changed || unit.version !== known.version) {
            items.push({ id: asked.id, later: true })
            continue
          }
          given.set(asked.id, unit)
          items.push(await textOf(asked, unit, model, deadline))
        }
        signal.throwIfAborted()
        // Nothing waits from here on, so what goes out is what is stored as it goes: an item that
        // was deleted or changed while the model wrote is not given as it was.
        const current = items.flatMap((item): Text[] => {
          const unit = given.get(item.id)
          if (unit === undefined) return [item]
          const { version } = reader.read(unit.ref) ?? {}
          return version === undefined
            ? []
            : version === unit.version
              ? [item]
              : [{ id: item.id, later: true }]
        })
        return { items: fitted(current) }
      }),
  }
}
