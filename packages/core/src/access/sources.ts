import type { DatabaseSync } from "node:sqlite"
import { ACCESS_AREAS, maskText, maskedText, widest } from "@eido/schemas"
import type { GateAssistantAskAnswer } from "@eido/schemas"
import type { AskAccess, SourceView } from "../ask/types"
import type { ModelClient } from "../inference/types"
import { sourcesOf } from "./areas"
import { readTopics } from "./cache"
import { judgeUnit } from "./model"
import type { AccessModel } from "./model"
import { accessTo, judgementsFor, topicsIn } from "./rules"
import type { AccessRules } from "./rules"
import { stillFound } from "./text"
import { matchesOf } from "./topics"
import type { AccessTopic } from "./topics"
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
  const names = new Map<string, readonly string[]>()
  const itemOf = new Map<string, string>()

  async function judge(
    unit: AccessUnit,
    client: ModelClient,
    deadline: AbortSignal
  ): Promise<ReturnType<typeof matchesOf> | undefined> {
    const needed = judgementsFor(layers, unit, party, ANSWER_FROM)
    if (needed === undefined) return undefined
    let judged: ReadonlyMap<string, number> = readTopics(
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
    return matchesOf(topicsIn(layers, unit.area), judged)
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
          if (open) {
            names.set(item, unit.names)
            facts.set(item, {
              area: unit.area,
              id: unit.id,
              addresses: [...unit.addresses],
              ...(unit.senderKinds === undefined
                ? {}
                : { senderKinds: [...unit.senderKinds] }),
              matches: found.matches,
              sensitive: found.sensitive,
            })
          }
          byItem.set(
            item,
            open
              ? {
                  text: (text) =>
                    maskedText(
                      maskText(text, {
                        hide: level.hide,
                        names: [
                          ...unit.names,
                          ...(unit.who === undefined ? [] : [unit.who]),
                        ],
                        terms,
                      })
                    ),
                  people:
                    !level.hide.includes("people") &&
                    !level.hide.includes("contact"),
                  when: !level.hide.includes("when"),
                }
              : undefined
          )
        }
        const view = byItem.get(item)
        if (
          view === undefined ||
          !stillFound(view.text(`${unit.about ?? ""}\n${unit.text}`), words)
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
      // The gate hides them all wherever it hides any, so each is named once.
      const named = new Set<string>()
      return [...items].flatMap((item) => {
        const source = facts.get(item)
        if (source === undefined) return []
        const fresh = (names.get(item) ?? []).filter((name) => !named.has(name))
        fresh.forEach((name) => named.add(name))
        return [{ ...source, names: fresh }]
      })
    },
  }
}
