import type { GateSetup, StackUpdate } from "../generated/types"
import { composeSetup } from "./compose"
import { fact } from "./facts"
import { updates } from "./features/updates"
import type { Fact } from "./model"

// The updater answers in codes; the doctor's declarations have the words. This is the one way from
// the first to the second, so the update card and the doctor say the same about the same update.

type Blocked = NonNullable<StackUpdate["blocked"]>
type Last = NonNullable<StackUpdate["last"]>
type Problem = GateSetup["problems"][number]

const BLOCKED = {
  split_plane: "split-plane",
  no_login_agent: "no-login-agent",
  no_running_version: "no-running-version",
  newer_node_needed: "newer-node-needed",
  disk_full: "disk-full",
  unsupported: "unsupported",
} as const satisfies Record<Blocked, string>

const RESULT = {
  installed: "installed",
  nothing_changed: "nothing-changed",
  went_back: "went-back",
  stuck: "stuck",
} as const satisfies Record<Last["result"], string>

const WHY = {
  download_failed: "It could not be downloaded.",
  build_failed: "It could not be built on this Mac.",
  mac_restarted: "The Mac restarted in the middle.",
  did_not_start: "The new version did not start.",
  database_failed: "The new version could not read eido's data.",
  did_not_answer: "The new version started and did not answer.",
  disk_full: "The disk was full.",
  stopped: "It was stopped.",
  unknown: "eido does not know why.",
} as const satisfies Record<NonNullable<Last["why"]>, string>

/** Whether eido can install an update by itself, and if not, why. */
export const installFact = (blocked: Blocked | undefined): Fact =>
  fact("updates.install", blocked === undefined ? "ready" : BLOCKED[blocked])

/** What the owner did in the app that going back could not keep. What they approved is never in it. */
const LOST =
  "What you asked, added or changed in the app while the new version ran was not kept."

/** Why it did not go in, and what became of what the owner did meanwhile. */
function detailOf({ result, why, lost }: Last): string | undefined {
  if (result === "installed") return undefined
  const reason = WHY[why ?? "unknown"]
  if (lost === true) return `${LOST} ${reason}`
  return result === "went_back" ? `Nothing was lost. ${reason}` : reason
}

/** How the last update ended, with the reason when it did not go in. */
export const lastUpdateFact = (last: Last): Fact =>
  fact("updates.last", RESULT[last.result], detailOf(last))

const problemOf = (one: Fact): Problem | undefined =>
  composeSetup([updates], undefined, [one]).problems[0]

/** Why eido cannot install by itself, in the doctor's words, with the next step. */
export const blockedProblem = (blocked: Blocked): Problem | undefined =>
  problemOf(installFact(blocked))

/** How an update ended that did not go in, in the doctor's words; undefined for one that did. */
export const lastUpdateProblem = (last: Last): Problem | undefined =>
  problemOf(lastUpdateFact(last))
