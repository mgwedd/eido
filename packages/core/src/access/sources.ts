import type { DatabaseSync } from "node:sqlite"
import {
  ACCESS_AREAS,
  maskText,
  maskedText,
  seeZone,
  sensitiveText,
  tokenize,
  widest,
  wordsHeld,
} from "@eido/schemas"
import type { AccessDecision, GateAssistantAskAnswer } from "@eido/schemas"
import type { AskAccess, SourceView } from "../ask/types"
import type { ModelClient } from "../inference/types"
import { sourcesOf } from "./areas"
import { factsOf } from "./facts"
import { judgeUnit, judgedUnit } from "./model"
import type { AccessModel } from "./model"
import { accessTo, judgementsFor, topicsIn } from "./rules"
import type { AccessRules } from "./rules"
import { HIDDEN, breathe, partsOf } from "./text"
import { matchesOf } from "./topics"
import type { AccessTopic, Sure } from "./topics"
import type { AccessUnit, UnitReader } from "./units"

// What a remote agent's question may draw on (ADR 0023). A document the owner's rules do not open
// to that party is left out before the model reads anything, and what the rules hide in an open
// one is taken out of the text first, so an answer cannot hold it in other words. The gate checks
// every source again from the facts, and hides again in the answer.

/** An answer in its own words is a summary, so less than one opens no source. */
const ANSWER_FROM = 30
/**
 * How long a question waits for judgements before it goes on without them. The question holds the
 * model meanwhile, so the owner's own next one waits as long.
 */
export const JUDGE_MS = 8_000

export type UsedSource = GateAssistantAskAnswer["used"][number]

export interface AskSources {
  access: AskAccess
  /** The items behind these documents, as facts for the gate. */
  used: (documents: readonly string[]) => UsedSource[]
}

export function createAskSources(deps: {
  db: DatabaseSync
  reader: UnitReader
  model: Pick<AccessModel, "modelId" | "contextTokens">
  rules: AccessRules
  party: string
  signal: AbortSignal
  /** Items whose judgement was not ready in time, for the next question about them. */
  wanted?: (unit: AccessUnit, topics: readonly AccessTopic[]) => void
  judgeMs?: number
}): AskSources {
  const { db, reader, model, party } = deps
  const { layers, terms } = deps.rules
  const facts = new Map<string, UsedSource>()
  const itemOf = new Map<string, string>()

  async function judge(
    unit: AccessUnit,
    client: ModelClient,
    deadline: AbortSignal
  ): Promise<ReturnType<typeof matchesOf> | undefined> {
    const needed = judgementsFor(layers, unit, party, ANSWER_FROM)
    if (needed === undefined) return undefined
    let judged: ReadonlyMap<string, Sure> = judgedUnit(
      db,
      unit,
      needed,
      model.modelId
    )
    if (judged.size < needed.length && !deadline.aborted)
      try {
        judged = await judgeUnit(
          { db, client, model, signal: deadline },
          unit,
          needed
        )
      } catch (error) {
        // Out of time: the question goes on with what is known. Anything else ends it.
        if (!deadline.aborted || deps.signal.aborted) throw error
      }
    if (judged.size < needed.length) deps.wanted?.(unit, needed)
    const { matches, sensitive } = matchesOf(
      topicsIn(layers, unit.area),
      judged
    )
    return {
      matches,
      // One of the owner's words in who it is from or its title is enough, as in every other tool.
      sensitive:
        sensitive ||
        sensitiveText(`${unit.who ?? ""}\n${unit.about ?? ""}`, terms),
    }
  }

  /** How the model may read an item that is open at this level. */
  function viewOf(unit: AccessUnit, level: AccessDecision): SourceView {
    const { hide } = level
    const names = [...unit.names, ...(unit.who === undefined ? [] : [unit.who])]
    const when = !hide.includes("when")
    // The calendar tools never give an event's notes, so an answer draws on them only where the
    // owner gives every word. Its place goes with its time, as there.
    const place =
      unit.place === undefined || seeZone(level.see) === "every"
        ? undefined
        : when
          ? unit.place
          : ""
    return {
      item(whole) {
        const options = { hide, names, terms, item: partsOf(whole) }
        return {
          title: maskedText(maskText(whole.title, options)),
          text: maskedText(
            maskText(place ?? whole.text, { ...options, under: whole.title })
          ),
        }
      },
      people: !hide.includes("people") && !hide.includes("contact"),
      when,
    }
  }

  const access: AskAccess = {
    sources: ACCESS_AREAS.filter(
      (area) => widest(layers, area, party).see >= ANSWER_FROM
    ).flatMap(sourcesOf),
    async open(documents, words, enough, client) {
      const deadline = AbortSignal.any([
        deps.signal,
        AbortSignal.timeout(deps.judgeMs ?? JUDGE_MS),
      ])
      const views = new Map<string, SourceView>()
      const byItem = new Map<string, SourceView | undefined>()
      for (const sha256 of documents) {
        if (views.size >= enough) break
        await breathe()
        deps.signal.throwIfAborted()
        const unit = reader.ofDocument(sha256)
        if (unit === undefined) continue
        const item = `${unit.area}:${unit.id}`
        if (!byItem.has(item)) {
          const found = await judge(unit, client, deadline)
          const level =
            found === undefined
              ? undefined
              : accessTo(layers, unit, found.matches, party)
          const open =
            found !== undefined &&
            level !== undefined &&
            level.see >= ANSWER_FROM &&
            !(found.sensitive && level.hide.includes("sensitive"))
          if (open)
            facts.set(item, {
              area: unit.area,
              ...factsOf(unit),
              matches: found.matches,
              sensitive: found.sensitive,
              length: unit.length,
              ...(unit.names.length === 0 ? {} : { names: [...unit.names] }),
            })
          byItem.set(item, open ? viewOf(unit, level) : undefined)
        }
        const view = byItem.get(item)
        if (view === undefined) continue
        const shown = view.item({ title: unit.about ?? "", text: unit.text })
        if (
          wordsHeld(words.flatMap(tokenize), {
            // The search also finds a mail by who is on it.
            names: view.people
              ? [unit.who ?? "", ...unit.names].join("\n")
              : "",
            text: `${shown.title}\n${shown.text}`.replaceAll(HIDDEN, " "),
          }) === 0
        )
          continue
        itemOf.set(sha256, item)
        views.set(sha256, view)
      }
      return views
    },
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
