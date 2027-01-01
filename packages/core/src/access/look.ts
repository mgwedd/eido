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
  HIDDEN,
  isApart,
  searchWords,
  seeZone,
  summaryCap,
  viewHolds,
  viewItem,
  wordsHeld,
  wordsWritten,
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
  peopleOf,
  within,
} from "./facts"
import type { Facts, FactsDeps } from "./facts"
import type { Listed } from "./listed"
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
import {
  TOPIC_LINE,
  cutFor,
  summaryLength,
  withoutHidden,
  withoutPasswords,
} from "./summary"
import type { HiddenFrom, SummaryWanted } from "./summary"
import { MAX_ABOUT, breathe } from "./text"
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
/** What the party wrote by stand-in, as the gate finds it (ADR 0025). */
type Apart = LookJob["apart"]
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
  /** The people on an item whose names the owner lets everyone see. */
  listed: (unit: AccessUnit) => Listed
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
    apart: Apart,
    signal: AbortSignal
  ) => Promise<(mail: string) => ThreadMail[]>
  look: (job: LookJob, signal: AbortSignal) => Promise<GateAssistantLookFacts>
  /** The same facts about these items, for a caller that found them another way. */
  facts: (
    units: readonly AccessUnit[],
    by: { topics: readonly AccessTopic[]; apart?: LookJob["apart"] },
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

/** An item whose texts the gate asked for, and what is hidden from whoever they are for. */
interface Asked {
  unit: AccessUnit
  hidden: HiddenFrom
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
    const { length, ...from } = wanted
    const hidden = { ...from, ...deps.words(), listed: deps.listed(unit) }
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
    const { part, cap, hide, own } = asked
    const people = peopleOf(unit, part === "who" ? "who" : undefined)
    const text: Text = {
      id: unit.id,
      names: [...unit.names],
      ...(people.length === 0 ? {} : { people }),
      ...(unit.sent === undefined ? {} : { sent: unit.sent }),
      ...(unit.who === undefined ? {} : { who: unit.who }),
      ...(unit.when === undefined ? {} : { when: unit.when.slice(0, 40) }),
    }
    if (part === "who") return text
    const hidden = { hide, ...deps.words(), listed: deps.listed(unit) }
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
    const made = await summary(
      unit,
      { length, hide, ...(own === undefined ? {} : { own }) },
      followed,
      model,
      signal
    )
    return made === undefined
      ? { ...text, later: true }
      : { ...text, summary: made }
  }

  /**
   * Whether an item holds one of a search's words once what is hidden is taken out of it. Only for
   * one of those is the model asked for something later: that it was, for a word that is hidden here,
   * would say that the word is.
   */
  function heldOpenly(
    unit: AccessUnit,
    hide: AccessDecision["hide"],
    words: readonly string[]
  ): boolean {
    const {
      who = "",
      about = "",
      text,
    } = withoutHidden(unit, {
      hide,
      ...deps.words(),
      listed: deps.listed(unit),
    })
    const plain = (part: string) => part.replaceAll(HIDDEN, "\n")
    return (
      wordsHeld(words, {
        names: plain(who),
        text: `${plain(about)}\n${plain(text)}`,
      }) > 0
    )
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
    const listed = deps.listed(unit)
    const hidden = { hide, ...owners, listed }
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
            : readSummary(db, unit, length, hidden, model.modelId)?.text
    const view = viewItem(
      {
        id: unit.id,
        names: unit.names,
        length: unit.length,
        ...(unit.who === undefined ? {} : { who: unit.who }),
        ...(listed.whoAs === undefined ? {} : { whoAs: listed.whoAs }),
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
      { ...owners, shown: listed.shown, given: reader.passwordsOf(unit) }
    )
    return {
      held: view === undefined || view === "count" ? 0 : viewHolds(view, words),
      ...(length > 0 &&
      written === undefined &&
      unit.text !== "" &&
      heldOpenly(unit, hide, words)
        ? { unwritten: { length, hide } }
        : {}),
    }
  }

  /**
   * The same texts without any password that one of them gives away, or the thread of one. A name is
   * `left` where the reader has people hidden, and said to be one.
   */
  const withoutGiven = (
    items: readonly Text[],
    given: readonly string[],
    asked: ReadonlyMap<string, Asked>
  ): Text[] =>
    items.map(({ who, about, text, summary, ...item }) => {
      const one = asked.get(item.id)
      // Nothing of it is given.
      if (one === undefined) return item
      const { unit, hidden } = one
      // A summary may be older than the mail of its thread that gives a password away.
      const all = [...new Set([...given, ...reader.passwordsOf(unit)])]
      const without = (value: string, hide = hidden.hide) =>
        withoutPasswords(value, unit, all, { ...hidden, hide })
      const texts = [who, about, text, summary].flatMap((value) => value ?? [])
      return {
        ...item,
        ...(who === undefined ? {} : { who: without(who) }),
        ...(about === undefined ? {} : { about: without(about) }),
        ...(text === undefined ? {} : { text: without(text) }),
        ...(summary === undefined ? {} : { summary: without(summary) }),
        ...(texts.every((value) => without(value) === without(value, []))
          ? {}
          : { left: true }),
      }
    })

  /** Cuts the longest texts until the whole answer is one the gate reads. */
  async function fitted(
    items: Text[],
    asked: ReadonlyMap<string, Asked>
  ): Promise<Text[]> {
    let room =
      MAX_ANSWER_BYTES -
      // As if each had a name left: how much is cut must not say that one has.
      bytes(items.map((item) => ({ ...item, text: "", left: true })))
    const long = items
      .filter((item) => item.text !== undefined)
      .sort((a, b) => bytes(a.text) - bytes(b.text))
    for (const [i, item] of long.entries()) {
      await breathe()
      const share = Math.max(0, Math.floor(room / (long.length - i)))
      let text = item.text ?? ""
      const hidden = asked.get(item.id)?.hidden
      while (hidden !== undefined && bytes(text) > share && text !== "")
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

  type Opened = {
    sensitive: boolean
    level: AccessDecision
    /** Closed while the model has not said what it is about. */
    closed: boolean
    /** What it has not said. */
    needed?: readonly AccessTopic[]
  }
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
    const { area, about = "", limit, party, layers, apart } = job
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
            const whole = judged.size === needed.length
            const { matches, sensitive } = matchesOf(
              topicsIn(layers, area),
              judged
            )
            const level = accessTo(layers, placed, matches, party)
            const named =
              !isApart(apart, placed) &&
              namesSensitive(placed.named, deps.words())
            const hides = level.hide.includes("sensitive")
            const closed = level.see < SHOWN_FROM || (sensitive && hides)
            if ((named && hides) || (closed && whole)) return false
            open.set(placed.id, {
              matches,
              sensitive: sensitive || named,
              level,
              closed,
              ...(whole ? {} : { needed }),
            })
            return true
          },
          over
        )
        const holding: (Found["items"][number] & { dated: boolean })[] = []
        for await (const unit of units) {
          const as = open.get(unit.id)
          if (as === undefined) continue
          // One it wrote by stand-in is found by what it wrote: any other word may be of the name.
          const own = wordsWritten(apart, unit, words)
          if (
            as.needed !== undefined &&
            (own === undefined
              ? heldOpenly(unit, as.level.hide, words)
              : own > 0)
          )
            wanted.push([unit, as.needed])
          if (as.closed) continue
          const { held, unwritten: summary } =
            own === undefined
              ? wordsIn(unit, as.level, words, model)
              : { held: own }
          if (held > 0)
            holding.push({
              unit,
              fact: { ...facts.factOf(unit, as, apart), words: held },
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
    async thread(topics, apart, signal) {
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
          const secret =
            sensitive ||
            (!isApart(apart, placed) &&
              namesSensitive(placed.named, deps.words()))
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
    facts: async (units, { topics, apart }, signal) => {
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
            {
              needed: [SENSITIVE_TOPIC, ...topics],
              topics,
              ...(apart === undefined ? {} : { apart }),
            },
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
        const given = new Map<string, Asked>()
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
          // In a thread the party began by stand-in, a name can stand where a password would.
          if (asked.own === undefined)
            for (const word of reader.passwordsOf(unit)) passwords.add(word)
          given.set(unit.id, {
            unit,
            hidden: {
              hide: asked.hide,
              ...deps.words(),
              listed: deps.listed(unit),
            },
          })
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
          withoutGiven(items, [...passwords], given),
          given
        )
        signal.throwIfAborted()
        // Nothing waits from here on, so what goes out is what is stored as it goes: an item that
        // was deleted or changed while the model wrote is not given as it was. Nor is what was
        // closed meanwhile.
        const current = fit.flatMap((item): Text[] => {
          const area = areas.get(item.id)
          if (area !== undefined && !isOpen(deps, area)) return []
          const unit = given.get(item.id)?.unit
          if (unit === undefined) return [item]
          const { version } = reader.read(unit.ref) ?? {}
          return version === undefined
            ? []
            : version === unit.version
              ? [item]
              : [{ id: item.id, later: true }]
        })
        return { items: current }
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
