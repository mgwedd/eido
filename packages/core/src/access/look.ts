import type {
  AccessArea,
  AccessDecision,
  AccessTopicMatches,
  GateAssistantLookFacts,
  GateAssistantLookTexts,
  GateAssistantTextTarget,
  GateAssistantWorkPoll,
} from "@eido/schemas"
import {
  searchWords,
  seeZone,
  summaryCap,
  viewHolds,
  viewItem,
} from "@eido/schemas"
import { conversationKey, textTarget } from "../prepared/conversation"
import { readSummary } from "./cache"
import {
  DAY_MS,
  LOOK_DEADLINE_MS,
  MAX_ANSWER_BYTES,
  asking,
  bytes,
  createFacts,
  isOpen,
  orNothing,
  within,
} from "./facts"
import type { Facts, FactsDeps } from "./facts"
import { summarizeUnit } from "./model"
import type { AccessModel } from "./model"
import { owedPlaces } from "./owed"
import { onStep } from "./pace"
import {
  SHOWN_FROM,
  accessTo,
  judgementsFor,
  namesSensitive,
  topicsIn,
} from "./rules"
import { TOPIC_LINE, cutFor, summaryLength } from "./summary"
import type { SummaryWanted } from "./summary"
import { MAX_ABOUT, breathe, withoutSecrets } from "./text"
import { SENSITIVE_TOPIC, matchesOf } from "./topics"
import type { AccessTopic } from "./topics"
import type { AccessUnit, PlacedUnit } from "./units"

// Core's answers to the gate's `look` and `look_texts` jobs (ADR 0023). The first says which items
// a remote agent may be given something of, as facts and never content; the gate decides on each,
// and the second gives it only the parts it let through. The gate's caller waits, so both answer
// within their time whatever the model is doing: what was not judged is said to be unjudged, and a
// summary that is not written yet is said to come later. A search goes by what the reader is given
// of each item and nothing else. It asks no model and answers on a whole step (`pace.ts`), so
// neither its answer nor its time says what was left out.
//
// `text_target` says who a text about one item would go to. Core knows the conversation, so it
// names it, and decides nothing: the gate, the Messages reader and the owner each check it.
//
// None of them gives anything of a text while the texts that are stored may be of a conversation
// the owner has closed (`textsCurrent`).

type Job = GateAssistantWorkPoll["jobs"][number]["job"]
type LookJob = Extract<Job, { kind: "look" }>
type LookTextsJob = Extract<Job, { kind: "look_texts" }>
type TextTargetJob = Extract<Job, { kind: "text_target" }>
type Fact = GateAssistantLookFacts["items"][number]
type Text = GateAssistantLookTexts["items"][number]

const MAX_TEXT_CHARS = 40_000
/** Summaries one search has written later, for items it could match by nothing else. */
const MOST_WANTED = 10
/** How long a list goes on past items its reader can never be given. */
const LIST_MS = 5_000
/** How long a search, or the list of threads, waits to hear which model there is. */
const MODEL_WAIT_MS = 2_000

export interface LookDeps extends FactsDeps {
  /** Stands in for the length of a search's step. */
  stepMs?: number
}

/** A mail as the rules ask about it, without its text. */
export interface ThreadMail extends PlacedUnit {
  matches: AccessTopicMatches
  sensitive: boolean
}

export interface Look {
  /**
   * The mails of the thread a mail is in, by what was judged of each before. One that was not
   * judged yet counts as sensitive and is judged next. None when nobody can be given one of them.
   */
  thread: (
    topics: readonly AccessTopic[],
    signal: AbortSignal
  ) => Promise<(mail: string) => ThreadMail[]>
  look: (job: LookJob, signal: AbortSignal) => Promise<GateAssistantLookFacts>
  /** The same facts about these items, for a caller that found them another way. */
  facts: (
    units: readonly AccessUnit[],
    topics: readonly AccessTopic[],
    signal: AbortSignal
  ) => Promise<GateAssistantLookFacts>
  texts: (
    job: LookTextsJob,
    signal: AbortSignal
  ) => Promise<GateAssistantLookTexts>
  target: (
    job: TextTargetJob,
    signal: AbortSignal
  ) => Promise<GateAssistantTextTarget>
}

export function createLook(
  deps: LookDeps,
  /** Shared with the job that reports changes, whose texts are asked for here too. */
  facts: Facts = createFacts(deps)
): Look {
  const { db, reader } = deps
  const now = deps.now ?? Date.now
  const deadlineMs = deps.deadlineMs ?? LOOK_DEADLINE_MS
  const modelSoon = (signal: AbortSignal): Promise<AccessModel | undefined> =>
    within(MODEL_WAIT_MS, signal, (deadline) =>
      orNothing(deps.model(), deadline)
    )

  async function summary(
    unit: AccessUnit,
    wanted: SummaryWanted,
    followed: boolean,
    model: AccessModel | undefined,
    signal: AbortSignal
  ): Promise<string | undefined> {
    const { length, hide } = wanted
    const hidden = { hide, ...deps.words() }
    // A transaction is one line already, written by code.
    if (unit.area === "money") return cutFor("text", unit, hidden, length)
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
      id: unit.id,
      names: [...unit.names],
      ...(unit.who === undefined ? {} : { who: unit.who }),
      ...(unit.when === undefined ? {} : { when: unit.when.slice(0, 40) }),
    }
    if (part === "who") return text
    const hidden = { hide, ...deps.words() }
    if (unit.about !== undefined)
      text.about = cutFor("about", unit, hidden, MAX_ABOUT)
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
      return { ...text, text: cutFor("text", unit, hidden, MAX_TEXT_CHARS) }
    const length = summaryLength(cap)
    if (length === 0 || unit.text === "") return text
    const made = await summary(unit, { length, hide }, followed, model, signal)
    return made === undefined
      ? { ...text, later: true }
      : { ...text, summary: made }
  }

  /**
   * What the model wrote of an item before another mail of its thread said that a word in it is a
   * password.
   */
  function withoutThread(
    unit: AccessUnit,
    text: string | undefined
  ): string | undefined {
    const given = reader.passwordsOf(unit)
    return text === undefined || given.length === 0
      ? text
      : withoutSecrets(text, { given })
  }

  /**
   * How many of a search's words a reader finds in what they are given of an item. A summary counts
   * only when it is written: writing one for every item a search might match would take minutes.
   */
  function wordsIn(
    unit: AccessUnit,
    { see, hide }: Pick<AccessDecision, "see" | "hide">,
    words: readonly string[],
    model: AccessModel | undefined
  ): { held: number; unwritten?: SummaryWanted } {
    const owners = deps.words()
    const hidden = { hide, ...owners }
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
          ? cutFor("text", unit, hidden, length)
          : model === undefined
            ? undefined
            : withoutThread(
                unit,
                readSummary(db, unit, length, hidden, model.modelId)?.text
              )
    const view = viewItem(
      {
        id: unit.id,
        names: unit.names,
        length: unit.length,
        ...(unit.who === undefined ? {} : { who: unit.who }),
        ...(unit.about !== undefined
          ? { about: cutFor("about", unit, hidden, MAX_ABOUT) }
          : zone === "about" && written !== undefined
            ? { about: written }
            : {}),
        ...(zone === "every"
          ? { text: cutFor("text", unit, hidden, MAX_TEXT_CHARS) }
          : {}),
        ...(zone === "summary" && written !== undefined
          ? { summary: written }
          : {}),
      },
      { see, hide },
      owners
    )
    return {
      held: view === undefined || view === "count" ? 0 : viewHolds(view, words),
      ...(length > 0 && written === undefined && unit.text !== ""
        ? { unwritten: { length, hide } }
        : {}),
    }
  }

  /** The same texts without any password that one of them gives away, or the thread of one. */
  function withoutPasswords(items: Text[], given: readonly string[]): Text[] {
    if (given.length === 0) return items
    const safe = (text: string) => withoutSecrets(text, { given })
    return items.map(({ about, text, summary, ...item }) => ({
      ...item,
      ...(about === undefined ? {} : { about: safe(about) }),
      ...(text === undefined ? {} : { text: safe(text) }),
      ...(summary === undefined ? {} : { summary: safe(summary) }),
    }))
  }

  /** Cuts the longest texts until the whole answer is one the gate reads. */
  async function fitted(
    items: Text[],
    hides: ReadonlyMap<string, SummaryWanted["hide"]>
  ): Promise<Text[]> {
    let room =
      MAX_ANSWER_BYTES - bytes(items.map((item) => ({ ...item, text: "" })))
    const long = items
      .filter((item) => item.text !== undefined)
      .sort((a, b) => bytes(a.text) - bytes(b.text))
    for (const [i, item] of long.entries()) {
      await breathe()
      const share = Math.max(0, Math.floor(room / (long.length - i)))
      let text = item.text ?? ""
      const hidden = { hide: hides.get(item.id) ?? [], ...deps.words() }
      while (bytes(text) > share && text !== "")
        text = cutFor(
          "text",
          { ...item, text },
          hidden,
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

  type Opened = { sensitive: boolean; level: AccessDecision }
  type Found = { items: { unit: AccessUnit; fact: Fact }[]; more: boolean }

  const placesOf = ({ area, days, owed }: LookJob) => {
    const since = new Date(now() - days * DAY_MS)
    return {
      area,
      since,
      ...(owed === true
        ? { among: owedPlaces(db, area, since, new Date(now())) }
        : {}),
    }
  }

  /** As many as fit in an answer the gate reads. */
  function fitting(items: Found["items"], more: boolean): Found {
    let size = 0
    const fit = items.findIndex(({ fact }) => {
      size += bytes(fact) + 1
      return size > MAX_ANSWER_BYTES
    })
    return fit === -1
      ? { items, more }
      : { items: items.slice(0, fit), more: true }
  }

  /** What goes to the gate of them, after which it may ask for their texts. */
  function reportOf({ items, more }: Found): GateAssistantLookFacts {
    for (const { unit } of items) facts.report(unit)
    return { items: items.map(({ fact }) => fact), more }
  }

  /** The newest items the party may be given something of, each judged while there is time. */
  const list = (job: LookJob, signal: AbortSignal): Promise<Found> =>
    within(deadlineMs, signal, async (deadline) => {
      const { limit, party, layers, skip = 0 } = job
      const units: AccessUnit[] = []
      for await (const unit of reader.items(
        placesOf(job),
        (placed) => judgementsFor(layers, placed, party, 1) !== undefined,
        AbortSignal.any([signal, AbortSignal.timeout(LIST_MS)])
      )) {
        units.push(unit)
        if (units.length > skip + limit) break
      }
      const page = units.slice(skip, skip + limit)
      const model =
        page.length === 0 ? undefined : await orNothing(deps.model(), deadline)
      const items: Found["items"] = []
      for (const unit of page) {
        await breathe()
        const fact = await facts.judge(unit, job, false, model, deadline)
        items.push({ unit, fact })
      }
      return fitting(items, units.length > skip + limit)
    })

  /**
   * The items whose view holds the most of the words, those with a date first and the newest first of
   * them. Every one the party may be given is looked at before any is left out for want of room.
   */
  async function search(job: LookJob, signal: AbortSignal): Promise<Found> {
    const { area, about = "", limit, party, layers } = job
    const words = searchWords(about)
    // Asked for once the answer is there, so that nothing else runs while it is timed.
    const wanted: Parameters<LookDeps["wanted"]>[] = []
    let unwritten = 0
    const found = await onStep(
      signal,
      async (over) => {
        const model = await modelSoon(signal)
        const open = new Map<string, Pick<Fact, "matches"> & Opened>()
        const units = reader.items(
          { ...placesOf(job), about },
          (placed) => {
            const needed = judgementsFor(layers, placed, party, SHOWN_FROM)
            if (needed === undefined) return false
            const judged = facts.judged(placed, needed, model)
            if (judged.size < needed.length) wanted.push([placed, needed])
            const { matches, sensitive } = matchesOf(
              topicsIn(layers, area),
              judged
            )
            const level = accessTo(layers, placed, matches, party)
            const secret =
              sensitive || namesSensitive(placed.named, deps.words())
            if (
              level.see < SHOWN_FROM ||
              (secret && level.hide.includes("sensitive"))
            )
              return false
            open.set(placed.id, { matches, sensitive: secret, level })
            return true
          },
          over
        )
        const holding: (Found["items"][number] & { dated: boolean })[] = []
        for await (const unit of units) {
          const as = open.get(unit.id)
          if (as === undefined) continue
          const { held, unwritten: summary } = wordsIn(
            unit,
            as.level,
            words,
            model
          )
          if (held > 0)
            holding.push({
              unit,
              fact: { ...facts.factOf(unit, as), words: held },
              dated: !as.level.hide.includes("when"),
            })
          else if (summary !== undefined && unwritten++ < MOST_WANTED)
            wanted.push([unit, [], summary])
        }
        holding.sort(
          (a, b) =>
            (b.fact.words ?? 0) - (a.fact.words ?? 0) ||
            Number(b.dated) - Number(a.dated) ||
            // The order of those without one must not tell it either.
            (a.dated ? 0 : a.unit.id.localeCompare(b.unit.id))
        )
        return fitting(
          holding.slice(0, limit).map(({ unit, fact }) => ({ unit, fact })),
          holding.length > limit
        )
      },
      deps.stepMs
    )
    for (const one of wanted) deps.wanted(...one)
    return found
  }

  return {
    async thread(topics, signal) {
      const asked = [SENSITIVE_TOPIC, ...topics]
      const model = await modelSoon(signal)
      return (mail) => {
        const units = reader.threadOf(mail)
        const mails = units.flatMap(({ ref }): ThreadMail[] => {
          const placed = reader.placed(ref)
          if (placed === undefined) return []
          const judged = facts.judged(placed, asked, model)
          if (judged.size < asked.length) deps.wanted(placed, asked)
          const { matches, sensitive } = matchesOf(topics, judged)
          const secret = sensitive || namesSensitive(placed.named, deps.words())
          return [{ ...placed, matches, sensitive: secret }]
        })
        return mails.length < units.length ? [] : mails
      }
    },
    look: async (job, signal) => {
      facts.forget()
      // The gate asks only about what is open. A mistake there must not get the owner's texts.
      const nothing = { items: [], more: false }
      if (!isOpen(deps, job.area)) return nothing
      const found =
        searchWords(job.about).length > 0
          ? await search(job, signal)
          : await list(job, signal)
      signal.throwIfAborted()
      // What was closed while the model read it is not given.
      return isOpen(deps, job.area) ? reportOf(found) : nothing
    },
    facts: async (units, topics, signal) => {
      facts.forget()
      const found = await within(deadlineMs, signal, async (deadline) => {
        const model =
          units.length === 0
            ? undefined
            : await orNothing(deps.model(), deadline)
        const items: Found["items"] = []
        for (const unit of units) {
          await breathe()
          const fact = await facts.judgeBy(
            unit,
            { needed: [SENSITIVE_TOPIC, ...topics], topics },
            false,
            model,
            deadline
          )
          items.push({ unit, fact })
        }
        return fitting(items, false)
      })
      signal.throwIfAborted()
      return reportOf(found)
    },
    texts: (job, signal) =>
      within(deadlineMs, signal, async (deadline) => {
        facts.forget()
        const model = job.items.some(
          ({ part }) => part === "summary" || part === "about"
        )
          ? await orNothing(deps.model(), deadline)
          : undefined
        const items: Text[] = []
        const areas = new Map<string, AccessArea>()
        const passwords = new Set<string>()
        for (const asked of job.items) {
          await breathe()
          const known = facts.known(asked)
          if (known === undefined) {
            items.push({ id: asked.id, unknown: true })
            continue
          }
          const unit = reader.read(known.ref)
          // Gone since: there is nothing to say about it.
          if (unit === undefined) continue
          // Closed since it was reported.
          if (!isOpen(deps, unit.area)) continue
          areas.set(unit.id, unit.area)
          // Something else than what the gate decided on. The next look judges it as it is now, and
          // for one that asked what changed it is listed once more, since it asks for an item once.
          if (unit.version !== asked.version) {
            if (known.followed) await facts.again(unit)
            items.push({ id: asked.id, later: true })
            continue
          }
          for (const word of reader.passwordsOf(unit)) passwords.add(word)
          items.push(await textOf(asked, unit, known.followed, model, deadline))
        }
        for (const other of job.beside ?? []) {
          await breathe()
          const known = facts.known(other)
          const unit = known && reader.read(known.ref)
          if (unit === undefined || !isOpen(deps, unit.area)) continue
          for (const word of reader.passwordsOf(unit)) passwords.add(word)
        }
        const fit = await fitted(
          withoutPasswords(items, [...passwords]),
          new Map(job.items.map(({ id, hide }) => [id, hide]))
        )
        signal.throwIfAborted()
        // Nor is what was closed while the model wrote.
        return {
          items: fit.filter(({ id }) => {
            const area = areas.get(id)
            return area === undefined || isOpen(deps, area)
          }),
        }
      }),
    target: ({ item, party, layers }, signal) =>
      within(deadlineMs, signal, async (deadline) => {
        const unit = isOpen(deps, "texts") ? reader.ofTexts(item) : undefined
        if (unit === undefined) return {}
        const { conversation, to, service } = textTarget(db, {
          key: conversationKey({ entityId: "", chat: unit.ref.chat }),
          anchorSha256: unit.sources.at(-1) ?? unit.id,
        })
        const needed = judgementsFor(layers, unit, party, 1)
        if (to === null || service === null || needed === undefined) return {}
        const model = await orNothing(deps.model(), deadline)
        const fact = await facts.judgeBy(
          unit,
          { needed, topics: topicsIn(layers, unit.area) },
          false,
          model,
          deadline
        )
        signal.throwIfAborted()
        return isOpen(deps, "texts")
          ? { target: { item: fact, conversation, to, service } }
          : {}
      }),
  }
}
