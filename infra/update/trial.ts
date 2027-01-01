// `stack trial`: what the update runs from a version it has just built, before that version gets to
// run eido (ADR 0029). It starts gate, core and web with EIDO_TRIAL=1: they open and migrate their
// databases, check them, answer, and do nothing else. The version starts itself because only it
// knows its own settings. `--check` runs the checks a start makes and starts nothing. Only the
// update runs this: the journal has to say so.
import { validateStackTrial, type StackTrial } from "@eido/schemas"

import type { Fetch } from "../tailscale/measure.ts"
import { LOOPBACK, type ProcessSpec } from "../stack/config.ts"
import {
  configFor,
  launchInOrder,
  preflight,
  resolveHost,
  stopStarted,
  type Deps,
} from "../stack/cli.ts"
import { withKeychainUnlock } from "../stack/keychain-unlock.ts"
import { versionOf } from "./layout.ts"
import { databasePath, databasePaths } from "./databases.ts"
import { DATABASE_NAME, type Journal, type Why } from "./journal.ts"

export type TrialDeps = Deps & {
  /** The update that runs now. */
  journal: () => Journal | undefined
  /** Whether the runner that started this is gone, so that nobody waits for the answer. */
  orphaned: () => boolean
}

/**
 * How long the gate and core may each take to answer in a trial, awake: they migrate their whole
 * database first. A live start opens one that is migrated and has the usual time.
 */
export const MIGRATE_MS = 10 * 60_000
const ORPHAN_POLL_MS = 250

/** The last line of a trial that failed, which the runner reads. */
export const TRIAL_LINE =
  /^trial: (did_not_start|database_failed|did_not_answer)$/m

/**
 * Where this version keeps its databases, which `--check` prints for the runner: the version that
 * updates may be from before one of them, and has to copy and put back that one too.
 */
const DATABASES_LINE = /^databases: (\{.*\})$/m

/** The databases in what `--check` printed, by name; none when it did not say. */
export function databasesIn(output: string): Record<string, string> {
  const line = DATABASES_LINE.exec(output)?.[1]
  if (line === undefined) return {}
  const value: unknown = JSON.parse(line)
  return Object.fromEntries(
    Object.entries(value ?? {}).map(([name, path]: [string, unknown]) => {
      if (!DATABASE_NAME.test(name) || typeof path !== "string")
        throw new Error("the new version did not say where its databases are")
      return [name, databasePath(name, path)]
    })
  )
}

const trialUrl = (spec: ProcessSpec): string =>
  spec.name === "web"
    ? spec.healthUrl
    : `http://${LOOPBACK}:${String(spec.port)}/trial`

async function ask(fetch: Fetch, url: string): Promise<StackTrial | undefined> {
  try {
    const checked = validateStackTrial(
      JSON.parse(await (await fetch(url)).text())
    )
    return checked.ok ? checked.value : undefined
  } catch {
    return undefined
  }
}

async function tryIt(
  deps: TrialDeps,
  commit: string
): Promise<Why | undefined> {
  const config = configFor(deps, "prod", await resolveHost(deps, true))
  for (const dir of config.privateDirs) deps.files.ensurePrivateDir(dir)
  const specs = config.processes.map((spec) =>
    withKeychainUnlock(
      {
        ...spec,
        // The gate and core name the commit in their answer, so another version's is not taken for it.
        env: { ...spec.env, EIDO_TRIAL: "1", EIDO_RUNNING_COMMIT: commit },
        healthUrl: trialUrl(spec),
        ...(spec.name === "web" ? {} : { readyTimeoutMs: MIGRATE_MS }),
      },
      deps
    )
  )
  // Its own parts alone: once the runner that asked for this is gone, the next one may have put
  // the version before back, under the same names.
  const started: { name: ProcessSpec["name"]; pid: number }[] = []
  const launch: Deps["launch"] = (spec, options) => {
    const launched = deps.launch(spec, options)
    started.push({ name: spec.name, pid: launched.pid })
    return launched
  }
  const stop = () => stopStarted(deps, config, started)
  // The next runner puts the databases back, so a trial it does not know of must not go on.
  const watch = setInterval(() => {
    if (!deps.orphaned()) return
    clearInterval(watch)
    void stop()
  }, ORPHAN_POLL_MS)
  try {
    const { failure } = await launchInOrder(
      { ...deps, launch },
      config,
      specs,
      "prod",
      true,
      () => !deps.orphaned()
    )
    if (failure !== undefined)
      return failure.includes("did not answer")
        ? "did_not_answer"
        : "did_not_start"
    for (const spec of specs) {
      if (spec.name === "web") continue
      const answer = await ask(deps.fetch, spec.healthUrl)
      if (answer === undefined) return "did_not_answer"
      if (answer.commit !== undefined && answer.commit !== commit)
        return "did_not_start"
      if (!answer.ok) {
        deps.err(`${spec.name}: ${answer.problem ?? "not ready"}`)
        return answer.problem === "database"
          ? "database_failed"
          : "did_not_start"
      }
    }
    return undefined
  } finally {
    clearInterval(watch)
    await stop()
  }
}

export async function trial(deps: TrialDeps, check: boolean): Promise<number> {
  const journal = deps.journal()
  const commit = versionOf(deps.repoRoot)
  if (
    commit === undefined ||
    journal?.commit !== commit ||
    journal.phase !== (check ? "building" : "trying")
  ) {
    deps.err("FAIL: only an update runs a trial; use pnpm stack:update")
    return 2
  }
  if (check) {
    // What keeps eido running and finishes a cut update. Loaded here, while the version before
    // still runs: after the switch a version that cannot load it has nobody left to take it back.
    try {
      await import("../stack/supervisor.ts")
      await import("../stack/supervisor-server.ts")
      await import("./turn.ts")
    } catch (error) {
      deps.err(
        `FAIL: this version cannot load what keeps eido running: ${error instanceof Error ? error.message : String(error)}`
      )
      return 1
    }
    const config = configFor(deps, "prod", await resolveHost(deps, true))
    deps.out(`databases: ${JSON.stringify(databasePaths(config))}`)
    return (await preflight(deps, { serve: true, background: true }, "prod"))
      ? 0
      : 1
  }
  const why = await tryIt(deps, commit)
  if (why === undefined) return 0
  deps.out(`trial: ${why}`)
  return 1
}
