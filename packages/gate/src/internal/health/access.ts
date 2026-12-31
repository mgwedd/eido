import type { DatabaseSync } from "node:sqlite"
import {
  ACCESS_AREAS,
  accessOffers,
  fact,
  KIND_ACCESS,
  parseThing,
  widest,
} from "@eido/schemas"
import type { Fact, Intent } from "@eido/schemas"
import { accessState, offeredToNobody, partiesIn } from "../access/layers"
import type { AccessState } from "../access/layers"
import {
  decideItem,
  layersFor,
  REMOTE_ASSISTANT,
  unaskedKind,
} from "../decisions/places"

// Facts about who gets what (ADR 0023), worked out from the rules in force by the same functions
// that decide. Which rules there are, and for whom, is never said.

/** Whether the rules let a party read anything at all, if only from one person or about one topic. */
export const readsSomething = (
  { layers }: AccessState,
  party: string
): boolean => ACCESS_AREAS.some((area) => widest(layers, area, party).see > 0)

/** Whether the rules let the assistant get or change anything at all. */
const getsSomething = ({ layers }: AccessState): boolean =>
  ACCESS_AREAS.some((area) => {
    const { see, act } = decideItem(layers, REMOTE_ASSISTANT, { area })
    return see > 0 || act > 0
  }) ||
  // A line for one person, topic or item can open where the area stays closed.
  layers.some(({ lines }) =>
    lines.some(
      ({ party, thing, see = 0, act = 0 }) =>
        party === REMOTE_ASSISTANT &&
        parseThing(thing)?.kind !== "area" &&
        (see > 0 || act > 0)
    )
  )

const isKind = (name: string): name is Intent["kind"] =>
  Object.hasOwn(KIND_ACCESS, name)

/** The changes to the owner's to-dos that the assistant can make without asking, if allowed. */
const TODO_CHANGES = Object.keys(KIND_ACCESS)
  .filter(isKind)
  .filter(
    (kind) =>
      KIND_ACCESS[kind].area === "todos" &&
      unaskedKind(kind, REMOTE_ASSISTANT) === "runs"
  )

const changesRun = (state: AccessState): boolean =>
  TODO_CHANGES.every(
    (kind) =>
      decideItem(layersFor(state, REMOTE_ASSISTANT, kind), REMOTE_ASSISTANT, {
        area: "todos",
      }).act === 2
  )

/** `assistant`: whether Claude is set up on this Mac; without it the rules are about nobody. */
export function accessFacts(db: DatabaseSync, assistant: boolean): Fact[] {
  const state = accessState(db)
  if (!state.verified) return [fact("access.defaults", "unsigned")]
  if (offeredToNobody(state, assistant))
    return [fact("access.defaults", "nobody")]
  const rules = state.layers.at(-1)
  const waits =
    rules !== undefined &&
    accessOffers(rules, state.chosen, partiesIn([rules])).length > 0
  return [
    fact("access.defaults", waits ? "waiting" : "signed"),
    // Rules signed before the two are linked count too: the owner is asked to choose first.
    fact(
      "claude.tools",
      getsSomething(state) ? (state.chosen ? "chosen" : "suggested") : "none"
    ),
    ...(assistant
      ? [fact("things.claude", changesRun(state) ? "runs" : "asks")]
      : []),
  ]
}
