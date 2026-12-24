import { FEATURES, sourceOf, validateSetupFacts, wordsOf } from "@eido/schemas"
import type { Fact } from "@eido/schemas"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { invalid, jsonBody } from "../phone/shared"

// What core tells the gate about its own syncs (ADR 0024), kept in memory for the doctor and used
// for nothing else. Core reads content from outside, so what it says is not trusted: only checks
// that are core's, only answers eido has words for, and a detail only when it is a count.

/** Core sends its facts every five minutes; older than this, they no longer say how it is. */
export const CORE_FACTS_TTL_MS = 15 * 60_000

export type CoreFacts = {
  take: (facts: readonly Fact[]) => void
  /** Core's last facts, `silent` when it has sent none for too long, `waiting` just after a start. */
  read: () => readonly Fact[] | "silent" | "waiting"
}

/** `clock` does not run while the Mac sleeps, so a night's sleep is not a silent core. */
export function createCoreFacts(
  clock: () => number = () => performance.now()
): CoreFacts {
  let heardAt = clock()
  let last: readonly Fact[] | undefined
  return {
    take: (facts) => {
      last = facts
      heardAt = clock()
    },
    read: () =>
      clock() - heardAt > CORE_FACTS_TTL_MS ? "silent" : (last ?? "waiting"),
  }
}

const COUNT = /^[0-9]{1,9}$/

/** `POST /health/facts` on the data-plane socket. */
export async function coreFactsRoute(
  request: GateRequest,
  core: Pick<CoreFacts, "take"> | undefined
): Promise<Reply | undefined> {
  if (request.method !== "POST" || request.path !== "/health/facts")
    return undefined
  if (core === undefined)
    return apiError(503, "unavailable", "the gate keeps no facts")
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  const checked = validateSetupFacts(body.value)
  if (!checked.ok) return invalid("a list of facts", checked.errors)
  const { facts } = checked.value
  for (const { check, code, detail } of facts) {
    if (sourceOf(check) !== "core")
      return apiError(403, "forbidden", "that check is not core's to answer")
    if (wordsOf(FEATURES, { check, code }) === undefined)
      return apiError(400, "invalid_request", "a check has no such answer")
    if (detail !== undefined && !COUNT.test(detail))
      return apiError(400, "invalid_request", "a detail from core is a count")
  }
  core.take(facts)
  return { status: 200, body: {} }
}
