import type { DatabaseSync } from "node:sqlite"
import { maskText, maskedText } from "@eido/schemas"
import type {
  AccessArea,
  AccessTopicMatches,
  GateAssistantLookFact,
  GateAssistantLookFacts,
  GateAssistantLookTexts,
  GateAssistantTextTarget,
  GateAssistantWorkPoll,
  MaskOptions,
} from "@eido/schemas"
import { queuedModelClient } from "../extraction/ingest"
import { conversationKey, textTarget } from "../prepared/conversation"
import { readSummary, readTopics } from "./cache"
import { judgeUnit, summarizeUnit } from "./model"
import type { AccessModel } from "./model"
import { TOPIC_LINE, summaryLength } from "./summary"
import { cutToWords, stillFound } from "./text"
import { SENSITIVE_TOPIC, matchesOf } from "./topics"
import type { AccessTopic } from "./topics"
import { wordsOf } from "./units"
import type { AccessUnit, UnitReader, UnitRef } from "./units"

// Core's answers to the gate's `look` and `look_texts` jobs (ADR 0023). The first says which items
// a remote agent's request matches, as facts and never content; the gate decides on each, and the
// second gives it only the parts it let through. The gate's caller waits, so both answer within
// their time whatever the model is doing: what was not judged is said to be unjudged, and a summary
// that is not written yet is said to come later.
//
// `text_target` says who a text about one item would go to. Core knows the conversation, so it
// names it, and decides nothing: the gate, the Messages reader and the owner each check it.

type Job = GateAssistantWorkPoll["jobs"][number]["job"]
type LookJob = Extract<Job, { kind: "look" }>
type LookTextsJob = Extract<Job, { kind: "look_texts" }>
type TextTargetJob = Extract<Job, { kind: "text_target" }>
type Text = GateAssistantLookTexts["items"][number]

/** How long either job may take, just inside the gate's own wait for a quick job (10 s). */
export const LOOK_DEADLINE_MS = 8_000
/** How long the gate has to ask for the texts of what a look reported. */
const REPORTED_MS = 2 * 60_000
/** The gate refuses an answer over 64 KiB; this leaves room for its envelope. */
export const MAX_ANSWER_BYTES = 60 * 1024
const MAX_TEXT_CHARS = 40_000
const DAY_MS = 86_400_000

export interface LookDeps {
  db: DatabaseSync
  reader: UnitReader
  /** The model on the Mac; rejects when there is none or it is away. */
  model: () => Promise<AccessModel>
  /** Whether the owner's rules, as last heard, give anyone anything in an area. */
  opensArea: (area: AccessArea) => boolean
  /** Whether the owner's rules could give anyone something of this item. */
  worthJudging: (unit: AccessUnit) => boolean
  /** The owner's words for sensitive subjects. */
  terms: () => MaskOptions["terms"]
  /** Items somebody just asked for whose judgement or summary was not ready. */
  wanted: (
    unit: AccessUnit,
    topics: readonly AccessTopic[],
    length?: number
  ) => void
  now?: () => number
  deadlineMs?: number
}

export interface Look {
  look: (job: LookJob, signal: AbortSignal) => Promise<GateAssistantLookFacts>
  texts: (
    job: LookTextsJob,
    signal: AbortSignal
  ) => Promise<GateAssistantLookTexts>
  target: (
    job: TextTargetJob,
    signal: AbortSignal
  ) => Promise<GateAssistantTextTarget>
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
    let judged: ReadonlyMap<string, number> = readTopics(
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

  /** What the gate decides on for a unit. */
  async function factOf(
    unit: AccessUnit,
    topics: readonly AccessTopic[],
    model: AccessModel | undefined,
    signal: AbortSignal
  ): Promise<GateAssistantLookFact> {
    const { matches, sensitive } = await judge(unit, topics, model, signal)
    return {
      id: unit.id,
      addresses: [...unit.addresses],
      ...(unit.senderKinds === undefined
        ? {}
        : { senderKinds: [...unit.senderKinds] }),
      matches,
      sensitive,
      length: unit.length,
    }
  }

  /**
   * Whether the words are still in the unit once what the agent is not to know is taken out of it.
   * A search finds near misses too, so an item that only a hidden name or number matched would
   * confirm a guess at it.
   */
  function foundBySight(
    unit: AccessUnit,
    hide: MaskOptions["hide"],
    words: readonly string[]
  ): boolean {
    const names =
      unit.who === undefined ? [...unit.names] : [...unit.names, unit.who]
    const options = { hide, names, terms: deps.terms() }
    const seen = [
      ...[...names, unit.about ?? ""].map((text) => maskText(text, options)),
      maskText(unit.text, {
        ...options,
        ...(unit.about === undefined ? {} : { under: unit.about }),
      }),
    ]
    return stillFound(seen.map(maskedText).join("\n"), words)
  }

  async function summary(
    unit: AccessUnit,
    length: number,
    model: AccessModel | undefined,
    signal: AbortSignal
  ): Promise<string | undefined> {
    // A transaction is one line already, written by code.
    if (unit.area === "money") return cutToWords(unit.text, length)
    const stored =
      model === undefined
        ? undefined
        : readSummary(db, unit, length, model.modelId)
    if (stored?.cap === length) return stored.text
    const made =
      model === undefined
        ? undefined
        : await orNothing(
            summarizeUnit(asking(model, signal), unit, length),
            signal
          )
    if (made === undefined) deps.wanted(unit, [], length)
    // A shorter one is within what the reader may have, and better than none.
    return made ?? stored?.text
  }

  async function textOf(
    asked: LookTextsJob["items"][number],
    unit: AccessUnit,
    model: AccessModel | undefined,
    signal: AbortSignal
  ): Promise<Text> {
    const { part, cap } = asked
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
      const line = await summary(unit, TOPIC_LINE, model, signal)
      return line === undefined
        ? { ...text, later: true }
        : { ...text, about: line }
    }
    text.length = unit.length
    if (part === "every")
      return { ...text, text: cutToWords(unit.text, MAX_TEXT_CHARS) }
    const length = summaryLength(cap)
    if (length === 0 || unit.text === "") return text
    const made = await summary(unit, length, model, signal)
    return made === undefined
      ? { ...text, later: true }
      : { ...text, summary: made }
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
    look: (job, signal) =>
      within(deadlineMs, signal, async (deadline) => {
        forget()
        // The gate asks only about what is open. A mistake there must not get the owner's texts.
        if (!deps.opensArea(job.area)) return { items: [], more: false }
        const { units, more } = reader.list({
          area: job.area,
          since: new Date(now() - job.days * DAY_MS),
          limit: job.limit,
          ...(job.about === undefined ? {} : { about: job.about }),
        })
        const model =
          units.length === 0
            ? undefined
            : await orNothing(deps.model(), deadline)
        const items: GateAssistantLookFact[] = []
        let size = 0
        for (const unit of units) {
          const fact = await factOf(unit, job.topics, model, deadline)
          size += bytes(fact) + 1
          if (size > MAX_ANSWER_BYTES) return { items, more: true }
          items.push(fact)
          report(unit)
        }
        signal.throwIfAborted()
        return { items, more }
      }),
    texts: (job, signal) =>
      within(deadlineMs, signal, async (deadline) => {
        forget()
        const model = job.items.some(
          ({ part }) => part === "summary" || part === "about"
        )
          ? await orNothing(deps.model(), deadline)
          : undefined
        const words = wordsOf(job.about)
        const items: Text[] = []
        for (const asked of job.items) {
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
          if (words.length > 0 && !foundBySight(unit, asked.hide, words))
            continue
          items.push(await textOf(asked, unit, model, deadline))
        }
        signal.throwIfAborted()
        return { items: fitted(items) }
      }),
    target: (job, signal) =>
      within(deadlineMs, signal, async (deadline) => {
        const unit = deps.opensArea("texts")
          ? reader.ofTexts(job.item)
          : undefined
        if (unit === undefined) return {}
        const { conversation, to, service } = textTarget(db, {
          key: conversationKey({ entityId: "", chat: unit.ref.chat }),
          anchorSha256: unit.sources.at(-1) ?? unit.id,
        })
        if (to === null || service === null) return {}
        const model = await orNothing(deps.model(), deadline)
        const item = await factOf(unit, job.topics, model, deadline)
        signal.throwIfAborted()
        return { target: { item, conversation, to, service } }
      }),
  }
}
