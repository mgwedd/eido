import type {
  GateAssistantLookFacts,
  GateAssistantLookTexts,
  GateAssistantWorkPoll,
} from "@eido/schemas"
import { readSummary } from "./cache"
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
import type { Facts, FactsDeps } from "./facts"
import { summarizeUnit } from "./model"
import type { AccessModel } from "./model"
import { owedPlaces } from "./owed"
import { TOPIC_LINE, summaryLength } from "./summary"
import type { SummaryWanted } from "./summary"
import { cutToWords } from "./text"
import type { AccessUnit } from "./units"

// Core's answers to the gate's `look` and `look_texts` jobs (ADR 0023). The first says which items
// a remote agent's request matches, as facts and never content; the gate decides on each, and the
// second gives it only the parts it let through. The gate's caller waits, so both answer within
// their time whatever the model is doing: what was not judged is said to be unjudged, and a summary
// that is not written yet is said to come later.

type Job = GateAssistantWorkPoll["jobs"][number]["job"]
type LookJob = Extract<Job, { kind: "look" }>
type LookTextsJob = Extract<Job, { kind: "look_texts" }>
type Fact = GateAssistantLookFacts["items"][number]
type Text = GateAssistantLookTexts["items"][number]

const MAX_TEXT_CHARS = 40_000

export type LookDeps = FactsDeps

export interface Look {
  look: (job: LookJob, signal: AbortSignal) => Promise<GateAssistantLookFacts>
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
    followed: boolean,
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
    followed: boolean,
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
        facts.forget()
        // The gate asks only about what is open. A mistake there must not get the owner's texts.
        if (!deps.opensArea(job.area)) return { items: [], more: false }
        const since = new Date(now() - job.days * DAY_MS)
        const { units, more } = reader.list({
          area: job.area,
          since,
          limit: job.limit,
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
          const fact = await facts.factOf(unit, job.topics, model, deadline)
          size += bytes(fact) + 1
          if (size > MAX_ANSWER_BYTES) return { items, more: true }
          items.push(fact)
          facts.report(unit)
        }
        signal.throwIfAborted()
        return { items, more }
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
          const known = facts.take(asked.id)
          const unit = known === undefined ? undefined : reader.read(known.ref)
          // Not reported, or gone since: there is nothing to say about it.
          if (known === undefined || unit === undefined) continue
          // Closed since it was reported.
          if (!deps.opensArea(unit.area)) continue
          // Something else than what the gate decided on. The next look judges it as it is now.
          if (known.changed || unit.version !== known.version) {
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
