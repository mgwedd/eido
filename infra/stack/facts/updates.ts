// How updates stand: what the updater answers on GET /update, in the doctor's words, and a checkout
// that was pulled but not put in place.
import { fact, type StackUpdate } from "@eido/schemas"

import { runFilePath, type StackConfig } from "../config.ts"
import type { Found, HostProbe } from "./probe.ts"

type Blocked = NonNullable<StackUpdate["blocked"]>
type Last = NonNullable<StackUpdate["last"]>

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

/** The updater's reason, as a sentence after "The last update did not work". */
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

/** Pulled, and not what runs: the checkout this doctor runs from is at another commit. */
async function pulled(
  probe: HostProbe,
  config: StackConfig
): Promise<string | undefined> {
  const running = probe.files
    .read(runFilePath(config, "running-commit"))
    ?.trim()
  if (running === undefined || running === "") return undefined
  const run = await probe.exec("git", [
    "-C",
    probe.repoRoot,
    "rev-parse",
    "HEAD",
  ])
  const head = run.stdout.trim()
  return run.code === 0 && head !== "" && head !== running
    ? `this checkout is at ${head.slice(0, 7)}, eido runs ${running.slice(0, 7)}`
    : undefined
}

const version = (update: StackUpdate) =>
  update.offer !== undefined
    ? "available"
    : update.lookedAt === undefined
      ? "not-looked"
      : "current"

function lastFact(last: Last | undefined): Found[] {
  if (last === undefined) return [{ fact: fact("updates.last", "none") }]
  // The owner has seen how it ended, and eido runs. Only an update that is stuck still needs them.
  if (last.seen && last.result !== "stuck" && last.result !== "installed")
    return []
  return [
    {
      fact: fact(
        "updates.last",
        RESULT[last.result],
        last.result === "installed" ? undefined : WHY[last.why ?? "unknown"]
      ),
      technical: `${last.commit} ${last.result}${last.why === undefined ? "" : `: ${last.why}`}`,
    },
  ]
}

export async function updateFacts(
  probe: HostProbe,
  config: StackConfig
): Promise<Found[]> {
  const [behind, update] = await Promise.all([
    pulled(probe, config),
    probe.update(),
  ])
  return [
    behind === undefined
      ? {
          fact: fact("updates.version", version(update)),
          ...(update.running === undefined
            ? {}
            : { technical: `running ${update.running.commit}` }),
        }
      : { fact: fact("updates.version", "not-running"), technical: behind },
    ...lastFact(update.last),
    {
      fact: fact(
        "updates.install",
        update.blocked === undefined ? "ready" : BLOCKED[update.blocked]
      ),
    },
    { fact: fact("updates.daily", update.daily ? "on" : "off") },
  ]
}
