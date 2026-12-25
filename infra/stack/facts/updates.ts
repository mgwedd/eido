// How updates stand: what the updater answers on GET /update, in the doctor's words, and a checkout
// that was pulled but not put in place.
import {
  fact,
  installFact,
  lastUpdateFact,
  type StackUpdate,
} from "@eido/schemas"

import { runFilePath, type StackConfig } from "../config.ts"
import type { Found, HostProbe } from "./probe.ts"

type Last = NonNullable<StackUpdate["last"]>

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
      fact: lastUpdateFact(last),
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
    { fact: installFact(update.blocked) },
    { fact: fact("updates.daily", update.daily ? "on" : "off") },
  ]
}
