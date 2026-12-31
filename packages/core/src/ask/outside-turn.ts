import type { HeldJob } from "../inference/held-job"
import type {
  AskDeps,
  OutsideQuestion,
  OutsideSource,
  OutsideTurn,
} from "./types"

/** Opens the outside readers for what was found for one question. */
export type OpenOutside = (
  sources: readonly OutsideSource[],
  terms: OutsideQuestion["terms"]
) => Promise<OutsideTurn | undefined>

/**
 * The way to an AI outside eido for one question, or undefined where none may be asked, whatever
 * the caller passed: only the owner's own question has one. The turn gives back its job before a
 * reader is asked, since the readers take jobs of their own and can be slow to answer.
 */
export function outsideFor(
  question: string,
  deps: Pick<
    AskDeps,
    | "outside"
    | "fenceQuestion"
    | "access"
    | "settings"
    | "conversation"
    | "now"
    | "timezone"
    | "signal"
  >,
  job: Pick<HeldJob, "end">
): OpenOutside | undefined {
  const { outside } = deps
  if (
    outside === undefined ||
    deps.fenceQuestion === true ||
    deps.access !== undefined ||
    deps.settings?.role === "assistant"
  )
    return undefined
  return async (sources, terms) => {
    const turn = await outside.open({
      question,
      sources,
      terms,
      followUp: (deps.conversation?.().length ?? 0) > 0,
      now: (deps.now ?? (() => new Date()))(),
      timezone: deps.timezone,
      signal: deps.signal,
    })
    if (turn === undefined) return undefined
    const { before, after, sent } = turn
    return {
      ...(before === undefined
        ? {}
        : {
            before: () => {
              job.end()
              return before()
            },
          }),
      after: () => {
        job.end()
        return after()
      },
      sent,
    }
  }
}
