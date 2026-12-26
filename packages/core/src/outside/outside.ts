import type { DatabaseSync } from "node:sqlite"
import {
  GateRequestError,
  GateUnavailableError,
  RemoteInferenceError,
} from "@eido/gate"
import type { InferenceClient } from "@eido/gate"
import {
  ACCESS_AREAS,
  APPLE_PROMPT_BYTES,
  LEAST_TO_ASK,
  MOST_GIVEN,
  MODEL_PARTIES,
  OUTSIDE_ANSWER_TOKENS,
  OUTSIDE_PROMPT_BYTES,
  givenAway,
  putBack,
  secretsOf,
  viewItem,
  widest,
  withoutGiven,
} from "@eido/schemas"
import type {
  AskReader,
  GateOutsideReply,
  GateOutsideRequest,
} from "@eido/schemas"
import { readSummary } from "../access/cache"
import { NOBODY_LISTED } from "../access/listed"
import { judgeUnit, judgedUnit, summarizeUnit } from "../access/model"
import type { AccessModel, Asking } from "../access/model"
import {
  accessTo,
  judgementsFor,
  topicsIn,
  unitNamesSensitive,
  wordsOf,
} from "../access/rules"
import type { AccessLayers } from "../access/rules"
import { matchesOf } from "../access/topics"
import { breathe, withoutSecrets } from "../access/text"
import { unitKey } from "../access/units"
import type { AccessUnit, UnitReader } from "../access/units"
import { ownersNow } from "../context/owners-time"
import { isGoodAnswer, isUsableAnswer, readerOf } from "../ask/answer"
import type { AskOutside, OnlyFailure, OutsideAnswer } from "../ask/types"
import { abortable, untilAborted } from "../inference/abortable"
import { AppleDeclinedError } from "../inference/apple"
import { holdJob } from "../inference/held-job"
import { reasonOf } from "../inference/reply"
import type { ModelClient } from "../inference/types"
import { allowance } from "./allowance"
import { makeItems, withoutGivenIn, withoutGivenOf } from "./items"
import type { FoundUnit, MadeItem, OpenedUnit } from "./items"
import { bytes } from "./shorten"

// Asks an AI outside eido one question of the owner's, where their access rules say so (ADR 0012,
// ADR 0023). It gathers the items the Mac found for the question, works out what the rules give
// each outside reader of them, and hands the gate no more than that. The gate decides again on
// every item, hides, writes the prompt and makes the call; nothing here can reach a provider.
//
// Only a question the owner typed comes here. A spoken one, a remote assistant's and everything
// eido does on its own stay on the Mac.
//
// What the items need from the Mac's model runs as jobs of its own on the queue, and no job is held
// while a provider answers. The caller must not hold one either.

/** Room for the question's frame, and for stand-ins longer than the detail they stand for. */
const FRAME_BYTES = 1_000
const ROOM = 0.85
/**
 * How long the model on the Mac may take to judge and sum up what is not ready yet: once before the
 * Mac answers and once after. Waiting for the queue does not count.
 */
const GATHER_MS = 20_000
/** How long the readers of one question may take to answer, all of them together. */
const ANSWER_MS = 90_000

/** What came of asking one reader. */
type Asked = { answer: OutsideAnswer } | { why: OnlyFailure }

const failureReason = (error: unknown): string =>
  error instanceof RemoteInferenceError ? error.reason : reasonOf(error)

/** Whether it is certain that nothing was sent, though the gate or Apple's model was asked. */
const stayedHere = (error: unknown): boolean =>
  error instanceof AppleDeclinedError
    ? !error.handed
    : error instanceof RemoteInferenceError
      ? error.code === "remote_refused"
      : error instanceof GateUnavailableError ||
        (error instanceof GateRequestError &&
          // A gate that cannot write a call down, or was told to stop, says 503 and sends nothing.
          ((error.status >= 400 && error.status < 500) || error.status === 503))

/**
 * The item without the passwords that are a name or an address on it. They are left in it for the
 * gate's own stand-ins (`withNamesLeft`), and nobody outside may read one here.
 */
function withoutLeft({ passwords, ...unit }: AccessUnit): AccessUnit {
  if (passwords === undefined) return unit
  const without = (text: string) => withoutSecrets(text, { given: passwords })
  return {
    ...unit,
    ...(unit.who === undefined ? {} : { who: without(unit.who) }),
    ...(unit.about === undefined ? {} : { about: without(unit.about) }),
    text: without(unit.text),
  }
}

export function createAskOutside(deps: {
  db: DatabaseSync
  reader: UnitReader
  /** Whether the texts that are stored are those of this choice of conversations. */
  textsOf: (choice: string) => boolean
  gate: Pick<InferenceClient, "rules" | "capabilities" | "outside">
  /** The main model on the Mac; rejects when there is none or it is away. */
  model: () => Promise<AccessModel>
  /** Apple's model, through Eido Helper; absent where the helper is not set up. */
  apple?: ModelClient
  log: (event: string, fields: Readonly<Record<string, string>>) => void
  gatherMs?: number
  answerMs?: number
}): AskOutside {
  const { db, reader, gate, log } = deps

  async function rulesNow() {
    try {
      const access = await gate.rules()
      const { layers, messages } = access
      return { layers, messages, ...wordsOf(access) }
    } catch (error) {
      log("outside.rules_unreadable", { reason: failureReason(error) })
      return undefined
    }
  }

  /** The readers that can be asked at all: their key and model, or Eido Helper for Apple's. */
  async function reachable(): Promise<ReadonlySet<string>> {
    const ready = new Set<string>(deps.apple === undefined ? [] : ["apple"])
    try {
      for (const { vendor, key, model } of (await gate.capabilities())
        .providers)
        if (key && model !== undefined) ready.add(vendor)
    } catch (error) {
      log("outside.providers_unreadable", { reason: failureReason(error) })
    }
    return ready
  }

  /**
   * The model on the Mac, for getting items ready before its own answer or after it. What it made
   * earlier is read whatever the time; what is missing is made while there is time. A failure that
   * is not the caller's stop ends the readers' turn: nobody is asked because a model here is down.
   */
  async function preparer(signal: AbortSignal | undefined) {
    const model = await deps.model()
    const job = holdJob(
      signal === undefined ? model.queue : abortable(model.queue, signal),
      "foreground"
    )
    const time = allowance(deps.gatherMs ?? GATHER_MS)
    let failed = false
    let told = false
    return {
      modelId: model.modelId,
      failed: () => failed,
      end: job.end,
      async run<T>(
        party: string,
        work: (asking: Asking) => Promise<T>
      ): Promise<T | undefined> {
        signal?.throwIfAborted()
        if (failed) return undefined
        try {
          if (!time.over()) {
            await job.take()
            return await time.spend((end) =>
              work({ db, client: job.client, model, signal: end })
            )
          }
        } catch (error) {
          signal?.throwIfAborted()
          if (!time.over()) {
            failed = true
            log("outside.gather_failed", { party, reason: reasonOf(error) })
            return undefined
          }
        }
        if (!told) log("outside.gather_out_of_time", { party })
        told = true
        return undefined
      },
    }
  }
  type Preparer = Awaited<ReturnType<typeof preparer>>

  const open: AskOutside["open"] = async ({
    question,
    sources,
    terms: words,
    followUp,
    now,
    timezone,
    signal,
  }) => {
    const rules = await untilAborted(rulesNow(), signal)
    if (rules === undefined) return undefined
    const { layers, messages, terms, flags } = rules
    const readers = MODEL_PARTIES.map(({ id }) => id).filter((party) =>
      ACCESS_AREAS.some(
        (area) => widest(layers, area, party).see >= LEAST_TO_ASK
      )
    )
    if (readers.length === 0) return undefined

    // Asked in one go with reading the items, for a sync can end while the Mac writes its answer: what
    // is read here would then be of the choice before, and the stored texts of the one in force.
    const textsOpen = messages !== undefined && deps.textsOf(messages)
    const units = new Map<string, FoundUnit>()
    // Every item the Mac found, even one nobody can be told about: a reader that goes first has to
    // have them all.
    const unknown: string[] = []
    for (const source of sources) {
      const stored = reader.ofDocument(source.documentId)
      const unit = stored === undefined ? undefined : withoutLeft(stored)
      if (unit === undefined) unknown.push(source.documentId)
      else {
        // The rules may open an event in one calendar and not in another it is in too.
        const key = JSON.stringify([unitKey(unit), ...(unit.keptIn ?? [])])
        const known = units.get(key)
        if (known === undefined) units.set(key, { unit, sources: [source] })
        else known.sources.push(source)
      }
    }
    if (units.size === 0) return undefined

    const answering = allowance(deps.answerMs ?? ANSWER_MS)
    const sent: AskReader[] = []
    /** Those that had their turn. */
    const asked = new Set<string>()
    let ready: Promise<ReadonlySet<string>> | undefined
    const available = async (party: string): Promise<boolean> => {
      ready ??= reachable()
      return (await untilAborted(ready, signal)).has(party)
    }

    /** What the rules give this reader of each item it may have some of. */
    async function levels(party: string, mac: Preparer): Promise<OpenedUnit[]> {
      const found: OpenedUnit[] = []
      for (const { unit, sources } of units.values()) {
        if (unit.area === "texts" && !textsOpen) continue
        const needed = judgementsFor(layers, unit, party, LEAST_TO_ASK)
        if (needed === undefined) continue
        const known = judgedUnit(db, unit, needed, mac.modelId)
        const judged =
          known.size === needed.length
            ? known
            : ((await mac.run(party, (asking) =>
                judgeUnit(asking, unit, needed)
              )) ?? known)
        const { matches, sensitive: said } = matchesOf(
          topicsIn(layers, unit.area),
          judged
        )
        // The gate is told nothing of the mail an attachment came with but its id.
        const sensitive = said || unitNamesSensitive(unit, { terms, flags })
        const level = accessTo(layers, unit, matches, party)
        if (level.see < LEAST_TO_ASK) continue
        // The gate refuses a whole question over one item it would withhold.
        const { id, who, about } = unit
        const view = viewItem(
          {
            id,
            sensitive,
            ...(who === undefined ? {} : { who }),
            ...(about === undefined ? {} : { about }),
          },
          level,
          { terms, flags }
        )
        if (typeof view === "object" && view.withheld !== true)
          found.push({ unit, sources, matches, sensitive, level })
      }
      return found
    }

    /**
     * Every password and code that the question or an item the Mac found gives away, also one that
     * this reader or nobody gets anything of. Undefined when there are too many to look for.
     */
    let telling: Promise<readonly string[] | undefined> | undefined
    async function readGiven(): Promise<readonly string[] | undefined> {
      const given = new Set(givenAway(secretsOf([{ text: question }])))
      const found = [
        ...[...units.values()].map(({ unit }) => unit),
        ...unknown.map((sha256) => ({
          ref: { kind: "document" as const, sha256 },
          sources: [sha256],
        })),
      ]
      for (const one of found) {
        await breathe()
        signal?.throwIfAborted()
        for (const value of givenAway(reader.passwordsOf(one))) given.add(value)
        if (given.size > MOST_GIVEN) {
          log("outside.too_many_secrets", {})
          return undefined
        }
      }
      return [...given]
    }
    const givenByAll = () => (telling ??= readGiven())

    const itemsFor = async (
      party: string,
      opened: readonly OpenedUnit[],
      mac: Preparer
    ): Promise<MadeItem[]> => {
      const given = await givenByAll()
      if (given === undefined) return []
      const most = party === "apple" ? APPLE_PROMPT_BYTES : OUTSIDE_PROMPT_BYTES
      /** Those that repeat what another one gives away. Their summary may hold a part of it. */
      const repeats = new Set<AccessUnit>()
      const clean: OpenedUnit[] = []
      for (const one of opened) {
        await breathe()
        const unit = withoutGivenOf(one.unit, given)
        if (unit !== one.unit) repeats.add(unit)
        clean.push({ ...one, unit })
      }
      const made = await makeItems(
        clean,
        Math.floor(most * ROOM) - FRAME_BYTES - bytes(question),
        words,
        { terms, flags },
        timezone,
        async (unit, length, hide) => {
          if (repeats.has(unit)) return undefined
          const hidden = { hide, terms, flags, listed: NOBODY_LISTED }
          const stored = readSummary(db, unit, length, hidden, mac.modelId)
          if (stored?.cap === length) return stored.text
          const made = await mac.run(party, (asking) =>
            summarizeUnit(asking, unit, length, hidden)
          )
          // A shorter one is within what the reader may have, and better than none.
          return made ?? stored?.text
        }
      )
      return made.map((one) => withoutGivenIn(one, given))
    }

    /** The answer of Apple's model to the prompt the gate cleared. */
    const askApple = async (
      apple: ModelClient,
      cleared: Extract<GateOutsideReply, { status: "cleared" }>,
      end: AbortSignal
    ): Promise<{ text: string; cutShort: boolean }> => {
      const { text, truncationSuspected, finishReason } = await apple.complete(
        {
          kind: "ask.answer",
          system: cleared.system,
          messages: [{ role: "user", content: cleared.prompt }],
          temperature: 0,
          maxTokens: OUTSIDE_ANSWER_TOKENS,
        },
        { signal: end }
      )
      return {
        text,
        cutShort: truncationSuspected || finishReason === "length",
      }
    }

    /** Sends one reader the question with these items. */
    async function send(
      party: string,
      made: readonly MadeItem[]
    ): Promise<Asked> {
      const request: GateOutsideRequest = {
        party,
        question: withoutGiven(question, (await givenByAll()) ?? []),
        today: ownersNow(now, timezone).date,
        items: made.map(({ item }) => item),
        // The gate refuses a text once another choice of conversations is in force.
        ...(messages !== undefined &&
        made.some(({ item }) => item.area === "texts")
          ? { messages }
          : {}),
      }
      const tags = request.items.map(({ tag }) => tag)
      if (answering.over()) {
        log("outside.out_of_time", { party })
        return { why: "not_asked" }
      }
      signal?.throwIfAborted()
      asked.add(party)
      let model: string | undefined
      // The gate hands a provider the items itself. Apple's model gets them from here.
      let handed = party !== "apple"
      const note = (): void => {
        sent.push(readerOf({ party, model, tags }))
      }
      try {
        return await answering.spend(async (time): Promise<Asked> => {
          const end =
            signal === undefined ? time : AbortSignal.any([time, signal])
          const reply = await untilAborted(
            gate.outside(request, { signal: end }),
            end
          )
          let text: string
          let cutShort: boolean
          if (reply.status === "answered") {
            ;({ text, model, cutShort = false } = reply)
          } else if (deps.apple === undefined) return { why: "not_asked" }
          else {
            handed = true
            ;({ text, cutShort } = await askApple(deps.apple, reply, end))
          }
          note()
          if (text.trim() === "") return { why: "no_use" }
          const count = (whole: boolean): number =>
            made.reduce(
              (sum, one) => sum + (one.whole === whole ? one.sources : 0),
              0
            )
          return {
            answer: {
              party,
              ...(model === undefined ? {} : { model }),
              text,
              cutShort,
              tags,
              read: { inFull: count(true), partially: count(false) },
              putBack: (answer) => putBack(answer, reply.standIns),
            },
          }
        })
      } catch (error) {
        signal?.throwIfAborted()
        const late = answering.over()
        log("outside.no_answer", {
          party,
          reason: late ? "timeout" : failureReason(error),
        })
        if (!handed || (!late && stayedHere(error))) return { why: "not_asked" }
        note()
        return {
          why:
            error instanceof RemoteInferenceError &&
            error.reason === "key_refused"
              ? "key_refused"
              : "no_answer",
        }
      }
    }

    /** Runs one round of readers with the Mac's model, which `work` gives back before it waits. */
    async function withMac<T>(
      work: (mac: Preparer) => Promise<T>
    ): Promise<T | undefined> {
      let mac: Preparer
      try {
        mac = await untilAborted(preparer(signal), signal)
      } catch (error) {
        signal?.throwIfAborted()
        log("outside.gather_failed", { reason: reasonOf(error) })
        return undefined
      }
      try {
        return await work(mac)
      } finally {
        mac.end()
      }
    }

    // A reader that may only go first has no part in a conversation that it knows nothing of.
    const ahead = readers.filter((party) =>
      isListed(layers, party, followUp ? ["only"] : ["first", "only"])
    )
    const before = () =>
      withMac(async (mac) => {
        for (const party of ahead) {
          const opened = await levels(party, mac)
          // It answers in the Mac's place only when the Mac would have nothing more to go on.
          if (
            unknown.length > 0 ||
            opened.length < units.size ||
            opened.some(({ level }) => (level.when ?? "fails") === "fails")
          )
            continue
          // It answers alone only where every item says so.
          const alone = opened.every(({ level }) => level.when === "only")
          if (!alone && followUp) continue
          const can = await available(party)
          const made = can ? await itemsFor(party, opened, mac) : []
          mac.end()
          let came: Asked
          if (!can || mac.failed()) came = { why: "not_asked" }
          else if (
            made.length < opened.length ||
            made.some(({ complete }) => !complete)
          )
            came = { why: "not_all" }
          else came = await send(party, made)
          if ("answer" in came) {
            const { answer } = came
            if (alone ? isUsableAnswer(answer) : isGoodAnswer(answer))
              return { answer, alone }
          }
          if (alone)
            return {
              unavailable: party,
              why: "why" in came ? came.why : ("no_use" as const),
            }
          if (mac.failed()) return undefined
        }
        return undefined
      })

    const after = () =>
      withMac(async (mac) => {
        for (const party of readers) {
          if (asked.has(party) || !(await available(party))) continue
          const opened = await levels(party, mac)
          const made = await itemsFor(party, opened, mac)
          mac.end()
          if (mac.failed()) return undefined
          if (made.length === 0) continue
          const came = await send(party, made)
          if ("answer" in came && isGoodAnswer(came.answer)) return came.answer
        }
        return undefined
      })

    return { ...(ahead.length === 0 ? {} : { before }), after, sent }
  }

  return { open }
}

/** Whether the rules have a line for this reader that says one of these. */
const isListed = (
  layers: AccessLayers,
  party: string,
  whens: readonly string[]
): boolean =>
  layers.some((layer) =>
    layer.lines.some(
      (line) =>
        line.party === party &&
        line.when !== undefined &&
        whens.includes(line.when)
    )
  )
