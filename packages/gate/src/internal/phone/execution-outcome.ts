import type { GateRetryResult } from "@eido/schemas"

/** The outcomes that mean an approved write did not complete; `executed` is the only one that did. */
export type NotRunOutcome = Exclude<GateRetryResult["execution"], "executed">

/**
 * How a refused or failed execution is reported (#913), from the executor's code and the intent's
 * stored state. A refusal before the claim leaves the intent approved and unattempted, so it can
 * run again; a failure moves the intent to failed; an unknown or unresolved outcome keeps the
 * claim and never runs again. `changed_during_execution` is also unknown: the external call had
 * already returned when the stored intent turned out to have changed, so the write may have been
 * sent and nothing was recorded for it. One rule for the decision and retry replies and for the
 * list of writes that did not run, so they cannot disagree.
 */
export function notRunOutcome(
  code: string,
  storedState: unknown
): NotRunOutcome {
  if (
    code === "outcome_unknown" ||
    code === "outcome_unresolved" ||
    code === "changed_during_execution"
  )
    return "unknown"
  return storedState === "failed" ? "failed" : "refused"
}
