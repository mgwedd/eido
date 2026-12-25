import type {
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
import { readSummary, readTopics } from "./cache"
import {
  DAY_MS,
  LOOK_DEADLINE_MS,
  MAX_ANSWER_BYTES,
  asking,
  bytes,
  createFacts,
  orNothing,
  within,
} from "./facts"
import type { Facts, FactsDeps, Followed } from "./facts"
import { summarizeUnit } from "./model"
import type { AccessModel } from "./model"
import { owedPlaces } from "./owed"
import { TOPIC_LINE, summaryLength } from "./summary"
import type { SummaryWanted } from "./summary"
import { breathe, cutToWords } from "./text"
import { SENSITIVE_TOPIC, isSensitive } from "./topics"
import type { AccessUnit } from "./units"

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

const MAX_TEXT_CHARS = 40_000
/** Summaries one search has written later, for items it could match by nothing else. */
const MOST_WANTED = 10
/** How long the list of threads waits to hear which model there is. */
const MODEL_WAIT_MS = 2_000

export type LookDeps = FactsDeps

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

export function createLook(
  deps: LookDeps,
  /** Shared with the job that reports changes, whose texts are asked for here too. */
  facts: Facts = createFacts(deps)
): Look {
  const { db, reader } = deps
  const now = deps.now ?? Date.now
  const deadlineMs = deps.deadlineMs ?? LOOK_DEADLINE_MS

  async function summary(
    unit: AccessUnit,
    wanted: SummaryWanted,
    followed: Followed | undefined,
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
            summarizeUnit(asking(db, model, signal), unit, length, hidden),
            signal
          )
    if (made === undefined) await facts.want(unit, [], followed, wanted)
    // A shorter one is within what the reader may have, and better than none.
    return made ?? stored?.text
  }

  async function textOf(
    asked: LookTextsJob["items"][number],
    unit: AccessUnit,
    followed: Followed | undefined,
    model: AccessModel | undefined,
    signal: AbortSignal
  ): Promise<Text> {
    const { part, cap, hide } = asked
    const text: Text = {
      id: asked.id,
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
        followed,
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
    const made = await summary(unit, { length, hide }, followed, model, signal)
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
        facts.forget()
        // The gate asks only about what is open. A mistake there must not get the owner's texts.
        if (!deps.opensArea(job.area)) return { items: [], more: false }
        const since = new Date(now() - job.days * DAY_MS)
        const { units, more } = reader.list({
          area: job.area,
          since,
          limit: job.limit,
          ...(job.skip === undefined ? {} : { skip: job.skip }),
          ...(job.about === undefined ? {} : { about: job.about }),
          ...(job.owed === true
            ? { among: owedPlaces(db, job.area, since, new Date(now())) }
            : {}),
        })
        const model =
          units.length === 0
            ? undefined
            : await orNothing(deps.model(), deadline)
        const items: Fact[] = []
        let size = 0
        for (const unit of units) {
          await breathe()
          const fact = await facts.factOf(unit, job.topics, model, deadline)
          size += bytes(fact) + 1
          if (size > MAX_ANSWER_BYTES) return { items, more: true }
          items.push(fact)
          facts.report(unit)
        }
        signal.throwIfAborted()
        return { items, more }
      }),
    find: (job, signal) =>
      within(deadlineMs, signal, async (deadline) => {
        facts.forget()
        const words = searchWords(job.about)
        const model = await orNothing(deps.model(), deadline)
        const items: GateAssistantLookFound["items"] = []
        let wanted = 0
        for (const asked of job.items) {
          await breathe()
          const known = facts.known(asked.id)
          const unit = known === undefined ? undefined : reader.read(known.ref)
          if (known === undefined || unit === undefined) continue
          if (!deps.opensArea(unit.area)) continue
          if (unit.version !== asked.version) continue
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
        facts.forget()
        const model = job.items.some(
          ({ part }) => part === "summary" || part === "about"
        )
          ? await orNothing(deps.model(), deadline)
          : undefined
        const items: Text[] = []
        for (const asked of job.items) {
          await breathe()
          const known = facts.known(asked.id)
          if (known === undefined) {
            items.push({ id: asked.id, unknown: true })
            continue
          }
          const unit = reader.read(known.ref)
          // Gone since: there is nothing to say about it.
          if (unit === undefined) continue
          // Closed since it was reported.
          if (!deps.opensArea(unit.area)) continue
          // Something else than what the gate decided on. The next look judges it as it is now, and
          // for one that asked what changed it changes once more, since it asks for an item once.
          if (unit.version !== asked.version) {
            if (known.followed !== undefined)
              await facts.again(unit, known.followed)
            items.push({ id: asked.id, later: true })
            continue
          }
          items.push(await textOf(asked, unit, known.followed, model, deadline))
        }
        signal.throwIfAborted()
        return { items: fitted(items) }
      }),
  }
}
