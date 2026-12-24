import type { DatabaseSync } from "node:sqlite"
import { validateSetupFacts } from "@eido/schemas"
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
