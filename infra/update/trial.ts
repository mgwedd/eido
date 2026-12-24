// `stack trial`: what the update runs from a version it has just built, before that version gets to
// run eido (ADR 0024). It starts gate, core and web with EIDO_TRIAL=1: they open and migrate their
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
  stopAll,
  type Deps,
} from "../stack/cli.ts"
import { withKeychainUnlock } from "../stack/keychain-unlock.ts"
import { versionOf } from "./layout.ts"
import { databasePaths } from "./databases.ts"
import { DATABASE_NAME, type Journal, type Why } from "./journal.ts"

export type TrialDeps = Deps & {
  /** The update that runs now. */
  journal: () => Journal | undefined
}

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
      return [name, path]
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

async function tryIt(deps: Deps, commit: string): Promise<Why | undefined> {
  const config = configFor(deps, "prod", await resolveHost(deps, true))
  for (const dir of config.privateDirs) deps.files.ensurePrivateDir(dir)
  const specs = config.processes.map((spec) =>
    withKeychainUnlock(
      {
        ...spec,
        env: { ...spec.env, EIDO_TRIAL: "1" },
        healthUrl: trialUrl(spec),
      },
      deps
    )
  )
  try {
    const { failure } = await launchInOrder(deps, config, specs, "prod", true)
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
    await stopAll(
      deps,
      config,
      specs.map((spec) => spec.name)
    )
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
