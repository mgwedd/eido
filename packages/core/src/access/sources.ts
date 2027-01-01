import type { DatabaseSync } from "node:sqlite"
import {
  ACCESS_AREAS,
  HIDDEN,
  isApart,
  listedName,
  maskParts,
  maskText,
  maskedText,
  searchWords,
  seeZone,
  summaryCap,
  tokenize,
  widest,
  withoutPlace,
  wordsHeld,
} from "@eido/schemas"
import type {
  AccessArea,
  AccessDecision,
  GateAssistantApart,
  GateAssistantAskAnswer,
  GateAssistantMailScope,
  MaskOptions,
} from "@eido/schemas"
import type { AskAccess, OpenHits, SourceView } from "../ask/types"
import { inPeriod } from "../index/search"
import { sourcesOf } from "./areas"
import { readSummary } from "./cache"
import { parseAddress } from "../propose/draft-recipients"
import { factsOf } from "./facts"
import { listedOn } from "./listed"
import { judgedUnit } from "./model"
import type { AccessModel } from "./model"
import { owedPlaces } from "./owed"
import { onStep } from "./pace"
import { accessTo, judgementsFor, namesSensitive, topicsIn } from "./rules"
import type { AccessRules } from "./rules"
import { summaryLength } from "./summary"
import { MAX_TEXT, breathe, namesOn, readOf } from "./text"
import { matchesOf } from "./topics"
import type { AccessTopic } from "./topics"
import { wordsWithoutPlace } from "./units"
import type { AccessUnit, Candidate, PlacedUnit, UnitReader } from "./units"

// What a remote agent's question may draw on (ADR 0023). A document the owner's rules do not open
// to that party is left out before the model reads anything, and what the rules hide in an open
// one is taken out of the text first, so an answer cannot hold it in other words. A document counts
// as found only by what the party is given of it, and so does its date. The gate checks every source
// again from the facts, and hides in the answer what looks like something the owner hides: it is not
// told who is on a source. What the party itself wrote by stand-in is left out too, with the replies
// to it (ADR 0025): the model would read who they are, and "yes" is an answer.
//
// A question with a `mail` scope draws on those mails and nothing else, through the same code: only
// which mails are looked at differs. They are read newest first, each as the summary kept of it for
// this reader where there is one, so that many fit in one prompt.

/** How often a word in the title counts, and how many words an ordinary text has: for ranking. */
const TITLE_COUNTS = 5
const USUAL_WORDS = 300
/** An answer in its own words is a summary, so less than one opens no source. */
const ANSWER_FROM = 30
/** The most mails one scoped question reads, the newest ones. */
export const SCOPE_MAILS = 20
const SCOPE_DAYS = 30
/** The furthest back a scope goes, also for a mail whose date the reader does not get. */
const SCOPE_MOST_DAYS = 365
const DAY_MS = 86_400_000
const SCOPE_NOTE =
  "These are mails the question was narrowed to, the newest of them. There may be others."
/** The longest summary there is, for a reader who may have every word. */
const LONGEST_SUMMARY = 4_000

export type UsedSource = GateAssistantAskAnswer["used"][number]

export interface AskSources {
  access: AskAccess
  /** The items behind these documents, as facts for the gate. */
  used: (documents: readonly string[]) => UsedSource[]
}

export function createAskSources(deps: {
  db: DatabaseSync
  reader: UnitReader
  model: Pick<AccessModel, "modelId">
  rules: AccessRules
  party: string
  /** What the party wrote by stand-in, as the gate finds it. */
  apart?: GateAssistantApart | undefined
  signal: AbortSignal
  /** Items that were not judged yet, for the next question about them. */
  wanted?: (unit: PlacedUnit, topics: readonly AccessTopic[]) => void
  /** Stands in for the length of a search's step. */
  stepMs?: number
  /** The mails the question is answered over. Without it, everything is searched. */
  scope?: GateAssistantMailScope | undefined
  now?: () => number
}): AskSources {
  const { db, reader, model, party } = deps
  const { layers, terms, flags } = deps.rules
  const facts = new Map<string, UsedSource>()
  const itemOf = new Map<string, string>()
  /** An event is another item in each calendar it is in: the rules may open one and not the other. */
  const keyOf = ({ area, id, keptIn = [] }: PlacedUnit): string =>
    JSON.stringify([area, id, ...keptIn])
  /** By item: none is asked about for a word that is hidden in it, since that would say so. */
  const unjudged = new Map<string, [PlacedUnit, readonly AccessTopic[]]>()
  /** The passwords that anything found gives away. They are hidden in all of it. */
  let given: readonly string[] = []

  const message = db.prepare(
    `SELECT t.body, t.occurred_at, f.chat, f.sender, f.from_me FROM message_facts f
     JOIN document_text t ON t.sha256 = f.sha256 WHERE f.sha256 = ?`
  )

  /**
   * Each message of a day of texts, by its own words, as the reader may have it. What is hidden is
   * looked for in the whole day, as it is where the day is given as one: one message asks for the
   * password and the next one holds nothing but it.
   */
  function messagesOf(
    unit: AccessUnit,
    options: MaskOptions
  ): ReadonlyMap<string, string> {
    let day = ""
    const parts = unit.sources.flatMap((sha256) => {
      const row = message.get(sha256)
      // No more of a day is read than in any other tool.
      if (row === undefined || day.length > MAX_TEXT) return []
      const said = reader.says(row)
      const by =
        row["from_me"] === 1 ? "Owner" : String(row["sender"] ?? "Someone")
      day += `${by}: `
      const start = day.length
      day += `${said}\n`
      return [{ body: String(row["body"]), start, end: start + said.length }]
    })
    const shown = new Map<string, string>()
    maskParts(day, parts, options).forEach((segments, i) => {
      const { body = "" } = parts[i] ?? {}
      const text = maskedText(segments)
      // The same words said twice are shown the way that shows less.
      const other = shown.get(body)
      if (other === undefined || !other.includes(HIDDEN)) shown.set(body, text)
    })
    return shown
  }

  /**
   * How the model may read an item that is open at this level. `own` holds what the rest of its thread
   * gives away, or for a text the days around it.
   */
  function viewOf(
    unit: AccessUnit,
    level: AccessDecision,
    own: readonly string[]
  ): SourceView {
    const { hide } = level
    const names = namesOn(unit)
    const when = !hide.includes("when")
    // The calendar tools never give an event's notes, so an answer draws on them only where the
    // owner gives every word. Its place goes with its time, as there.
    const place =
      unit.place === undefined ||
      (seeZone(level.see) === "every" &&
        (when || wordsWithoutPlace(unit) !== undefined))
        ? undefined
        : when
          ? unit.place
          : ""
    const people = !hide.includes("people") && !hide.includes("contact")
    const listed = listedOn(layers, unit)
    const options = (): MaskOptions => ({
      hide,
      names,
      terms,
      flags,
      given: [...own, ...given],
      shown: listed.shown,
    })
    const shown = (text: string, under?: string): string => {
      const hidden = (value: string, kinds: typeof hide): string =>
        maskedText(
          maskText(value, {
            ...options(),
            hide: kinds,
            ...(under === undefined ? {} : { under }),
          })
        )
      if (when || unit.place === undefined) return hidden(text, hide)
      // A password goes first: with a place taken out of it, nobody could tell the rest for one.
      const placeless = withoutPlace(hidden(text, []), unit.place)
      return withoutPlace(hidden(placeless, hide), unit.place)
    }
    let texts:
      { given: typeof given; shown: ReadonlyMap<string, string> } | undefined
    const shownText = (body: string): string => {
      // What the other items give away is known only once all of them were found.
      if (texts?.given !== given)
        texts = { given, shown: messagesOf(unit, options()) }
      return texts.shown.get(body) ?? HIDDEN
    }
    return {
      item(whole) {
        if (unit.ref.kind === "texts")
          return { title: "", text: shownText(whole.text) }
        // No password is looked for past what is read of a text, so nothing past it is given.
        const title = readOf(whole.title)
        return {
          title: shown(title),
          text: shown(readOf(place ?? whole.text), title),
        }
      },
      person(who) {
        if (people) return shown(who)
        // A name the owner lists shows, of someone eido is sure the item is from or with.
        // Of a text it comes as "Mira Holt (+1 555 555 0123)".
        const handle = /\(([^()]+)\)$/u.exec(who)?.[1]
        const address = parseAddress(who) ?? who
        const one = unit.people.find(
          (person) =>
            person.address === address ||
            (unit.area === "texts" && person.address === handle)
        )
        return one === undefined ? "" : shown(listedName(layers, one) ?? "")
      },
      when,
    }
  }

  const written = db.prepare(
    "SELECT title, body FROM document_text WHERE sha256 = ?"
  )
  /**
   * How well a document fits the words, going by what the party is given of it alone, or undefined
   * when one of them is not in that.
   */
  function fitOf(
    sha256: string,
    { unit, view }: Pick<Open, "unit" | "view">,
    words: readonly string[]
  ): number | undefined {
    const row = written.get(sha256)
    const shown = view.item({
      title: String(row?.["title"] ?? ""),
      text: String(row?.["body"] ?? ""),
    })
    const title = shown.title.replaceAll(HIDDEN, " ")
    const text = shown.text.replaceAll(HIDDEN, " ")
    const held = wordsHeld(words, {
      // The search also finds a mail by who is on it.
      names: [
        // It is told of a group by nothing the party is given.
        [
          unit.who ?? "",
          ...unit.names.filter((name) => name !== unit.groupName),
        ].join("\n"),
        ...unit.people.map(({ address }) => address),
      ]
        .map(view.person)
        .join("\n")
        .replaceAll(HIDDEN, " "),
      text: `${title}\n${text}`,
    })
    if (held < words.length) return undefined
    const said = tokenize(text)
    const times = (tokens: readonly string[]): number =>
      tokens.filter((token) => words.includes(token)).length
    const found = TITLE_COUNTS * times(tokenize(title)) + times(said)
    // As the index ranks: more often counts for less each time, and in a long text for less too.
    return found / (found + 0.5 + said.length / USUAL_WORDS)
  }

  type Open = {
    unit: AccessUnit
    level: AccessDecision
    view: SourceView
    passwords: readonly string[]
    /** Closed while the model has not said what it is about. */
    closed: boolean
    /** What it has not said, without which the item may be more closed than it is. */
    needed?: readonly AccessTopic[]
  }

  /**
   * An item as the party may read it by what was judged of it before, or undefined when it may not
   * whatever the model says.
   */
  function opened(placed: PlacedUnit): Open | undefined {
    if (isApart(deps.apart, placed)) return undefined
    const needed = judgementsFor(layers, placed, party, ANSWER_FROM)
    if (needed === undefined) return undefined
    const judged = judgedUnit(db, placed, needed, model.modelId)
    const known = matchesOf(topicsIn(layers, placed.area), judged)
    const level = accessTo(layers, placed, known.matches, party)
    const hides = level.hide.includes("sensitive")
    // One of the owner's words in who it is from or its title is enough, as in every other tool.
    const named = namesSensitive(placed.named, { terms, flags })
    const sensitive = known.sensitive || named
    const whole = judged.size === needed.length
    const closed = level.see < ANSWER_FROM || (sensitive && hides)
    if ((named && hides) || (closed && whole)) return undefined
    const unit = reader.read(placed.ref)
    if (unit === undefined) return undefined
    facts.set(keyOf(placed), {
      area: unit.area,
      ...factsOf(unit),
      ...(unit.keptIn === undefined ? {} : { keptIn: [...unit.keptIn] }),
      matches: known.matches,
      sensitive,
      length: unit.length,
      ...(unit.changed === undefined ? {} : { changed: unit.changed }),
    })
    const passwords = reader.passwordsOf(unit)
    return {
      unit,
      level,
      view: viewOf(unit, level, passwords),
      passwords,
      closed,
      ...(whole ? {} : { needed }),
    }
  }

  /** Every item found so far, so that no other one is read twice. */
  const byItem = new Map<string, Open | undefined>()

  /**
   * An item at a place that holds every word in what the party is given of it, and that it may be
   * answered from now. `dated` is whether it is in the time asked for, going by a date it is given.
   */
  function hitAt(
    sha256: string,
    placed: PlacedUnit,
    words: readonly string[],
    dated: (open: Open) => boolean
  ): { item: string; open: Open } | undefined {
    const item = keyOf(placed)
    if (!byItem.has(item)) byItem.set(item, opened(placed))
    const open = byItem.get(item)
    if (
      open === undefined ||
      !dated(open) ||
      fitOf(sha256, open, words) === undefined
    )
      return undefined
    if (open.needed !== undefined) unjudged.set(item, [placed, open.needed])
    return open.closed ? undefined : { item, open }
  }

  /** Answers on a whole step, and only then asks for what was not judged. */
  async function timed(
    find: (over: AbortSignal) => Promise<OpenHits>
  ): Promise<OpenHits> {
    const answer = await onStep(deps.signal, find, deps.stepMs)
    // Only now, so that nothing else runs while it is timed.
    for (const [unit, topics] of unjudged.values()) deps.wanted?.(unit, topics)
    return answer
  }

  const searchAll: AskAccess["search"] = (query, enough) =>
    timed(async (over) => {
      const words = [...new Set(tokenize(query.terms.join(" ")))]
      const { found, spelled } = reader.candidates(words, access.sources)
      const hits: { candidate: Candidate; open: Open }[] = []
      for (const candidate of found) {
        if (hits.length >= enough) break
        await breathe()
        if (over.aborted) break
        const placed = reader.placed({
          kind: "document",
          sha256: candidate.sha256,
        })
        if (placed === undefined) continue
        const hit = hitAt(
          candidate.sha256,
          placed,
          words,
          // Whoever is not given a date cannot find it by asking for one either.
          (open) => !open.view.when || inPeriod(candidate.occurredAt, query)
        )
        if (hit === undefined) continue
        itemOf.set(candidate.sha256, hit.item)
        hits.push({ candidate, open: hit.open })
      }
      deps.signal.throwIfAborted()
      given = [...new Set(hits.flatMap(({ open }) => open.passwords))]
      // What one gives away may be the word that another was found by.
      const left = hits.flatMap(({ candidate: { sha256 }, open }) => {
        const score = fitOf(sha256, open, words)
        return score === undefined ? [] : [{ sha256, score, open }]
      })
      return {
        hits: left
          .map(({ sha256, score }) => ({ sha256, score }))
          .sort((a, b) => b.score - a.score),
        views: new Map(left.map(({ sha256, open }) => [sha256, open.view])),
        spelled,
      }
    })

  /**
   * How the model reads a mail of a scope: as the summary kept of it for a reader this is hidden
   * from, where there is one, and hidden in again as any text is.
   */
  function summedView({ unit, level, view }: Open): SourceView {
    const length = summaryLength(
      seeZone(level.see) === "summary"
        ? summaryCap(level.see, unit.length)
        : LONGEST_SUMMARY
    )
    const kept =
      length === 0
        ? undefined
        : readSummary(
            db,
            unit,
            length,
            { hide: level.hide, terms, flags, listed: listedOn(layers, unit) },
            model.modelId
          )
    return kept === undefined
      ? view
      : {
          ...view,
          item: (whole) => view.item({ title: whole.title, text: kept.text }),
        }
  }

  /**
   * The mails of a scope, newest first. The words a plan would search for play no part: the scope
   * is the asker's argument and nothing else.
   */
  const searchScope = (
    { about, days = SCOPE_DAYS, owed }: GateAssistantMailScope,
    enough: number
  ): Promise<OpenHits> =>
    timed(async (over) => {
      const at = (deps.now ?? Date.now)()
      const since = new Date(at - SCOPE_MOST_DAYS * DAY_MS)
      const from = new Date(at - days * DAY_MS).toISOString()
      const period = { after: { at: from, day: from.slice(0, 10) } }
      const words = searchWords(about)
      // Words that come to nothing must not come to every mail.
      const places =
        about !== undefined && words.length === 0
          ? []
          : reader.refs({
              area: "email",
              since,
              ...(about === undefined ? {} : { about }),
            })
      const waiting =
        owed === true
          ? new Set(
              owedPlaces(db, "email", since, new Date(at)).flatMap((ref) =>
                ref.kind === "document" ? [ref.sha256] : []
              )
            )
          : undefined
      const hits: { sha256: string; date: string; open: Open }[] = []
      for (const ref of places) {
        if (hits.length >= Math.min(enough, SCOPE_MAILS)) break
        if (ref.kind !== "document" || waiting?.has(ref.sha256) === false)
          continue
        await breathe()
        if (over.aborted) break
        const placed = reader.placed(ref)
        if (placed === undefined) continue
        const date = placed.changed ?? ""
        const hit = hitAt(
          ref.sha256,
          placed,
          words,
          (open) =>
            // A file that came with a mail is not one of the mails.
            open.unit.within === undefined &&
            (!open.view.when || inPeriod(date, period))
        )
        if (hit === undefined) continue
        itemOf.set(ref.sha256, hit.item)
        hits.push({ sha256: ref.sha256, date, open: hit.open })
      }
      deps.signal.throwIfAborted()
      given = [...new Set(hits.flatMap(({ open }) => open.passwords))]
      // What one gives away may be the word that another was found by.
      const left = hits.filter(
        ({ sha256, open }) => fitOf(sha256, open, words) !== undefined
      )
      // Those without a date come after, in an order that says nothing of when they came.
      left.sort(
        (a, b) =>
          Number(b.open.view.when) - Number(a.open.view.when) ||
          (a.open.view.when
            ? b.date.localeCompare(a.date)
            : a.sha256.localeCompare(b.sha256))
      )
      return {
        hits: left.map(({ sha256 }, i) => ({
          sha256,
          score: left.length - i,
        })),
        views: new Map(
          left.map(({ sha256, open }) => [sha256, summedView(open)])
        ),
        // No passage is picked out: each mail is read from its start.
        spelled: new Set(),
      }
    })

  const { scope } = deps
  const areas: readonly AccessArea[] =
    scope === undefined ? ACCESS_AREAS : ["email"]
  const access: AskAccess = {
    sources: areas
      .filter((area) => widest(layers, area, party).see >= ANSWER_FROM)
      .flatMap(sourcesOf),
    ...(scope === undefined
      ? { search: searchAll }
      : {
          plan: { terms: [], wants: "summarize" as const },
          note: SCOPE_NOTE,
          search: (_query, enough) => searchScope(scope, enough),
        }),
  }

  return {
    access,
    used: (documents) => {
      const items = new Set(
        documents.flatMap((sha256) => itemOf.get(sha256) ?? [])
      )
      return [...items].flatMap((item) => facts.get(item) ?? [])
    },
  }
}
