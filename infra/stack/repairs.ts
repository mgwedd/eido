// What eido can put right by itself (ADR 0025): each repair is safe to run twice, and brings back only
// what the owner has set up. `apply-routes` opens eido's own address again, also after a start with
// `--no-serve`. The app, behind a passkey, and `pnpm stack:doctor --fix` run one when asked. The
// supervisor's minute timer runs two without asking: a crashed process (`heal`, cli.ts) and old
// versions. Serve routes that are gone wait for the button, since nothing tells a route Tailscale
// lost from one the owner took away. While an update runs or was cut off only the settings are
// repaired, since it cannot be finished without them. After `pnpm stack:stop`, and while eido's settings
// cannot be read, only the two that start nothing run: a part must not start without a limit the
// owner set, and the copies an update left hold what the owner may have deleted since, so their week
// ends whether eido runs or not.
import type { Repair } from "@eido/schemas"

import {
  bootstrapArgs,
  kickstartArgs,
  LABEL,
  layout,
  parsePrint,
  printArgs,
  SMALL_LABEL,
  type Label,
} from "../llama/launchd.ts"
import type { Exec } from "./ports.ts"
import { addRepaired, type SetupFileDeps } from "./setup-file.ts"

/** Why a repair did not run; nothing was changed. */
export class RepairRefused extends Error {
  readonly code: "busy" | "stack_not_running" | "unavailable"
  constructor(
    code: "busy" | "stack_not_running" | "unavailable",
    message: string
  ) {
    super(message)
    this.code = code
  }
}

export type Repairs = {
  /** An update runs now: it stops and starts the same parts. */
  updating: () => boolean
  /** The owner stopped eido, so nothing may start it. */
  stopped: () => boolean
  /** Why eido's settings cannot be used, so nothing may start with what is left of them. */
  unreadable: () => Error | undefined
  /** Each does its work and says whether there was any to do; it throws when it could not. */
  run: Readonly<Record<Repair, () => Promise<boolean>>>
  file: SetupFileDeps
}

/** What the timer repairs without asking. */
const BY_ITSELF: readonly Repair[] = ["clean-old-versions"]
const STARTS_NOTHING: ReadonlySet<Repair> = new Set([
  "clean-old-versions",
  "mend-settings",
])

/** Why `name` may not run now, whatever it would find to do. */
export function repairRefusal(
  deps: Pick<Repairs, "stopped" | "unreadable">,
  name: Repair
): RepairRefused | undefined {
  if (STARTS_NOTHING.has(name)) return undefined
  const unreadable = deps.unreadable()
  if (unreadable !== undefined)
    return new RepairRefused(
      "unavailable",
      `eido's settings have to be put right first: ${unreadable.message}`
    )
  return deps.stopped()
    ? new RepairRefused(
        "stack_not_running",
        "eido is stopped; start it with pnpm stack:prod --background"
      )
    : undefined
}

/** Runs one repair and remembers it when it changed something. */
export async function repair(deps: Repairs, name: Repair): Promise<boolean> {
  if (deps.updating() && name !== "mend-settings")
    throw new RepairRefused("busy", "an update is running; it starts eido")
  const refusal = repairRefusal(deps, name)
  if (refusal !== undefined) throw refusal
  const changed = await deps.run[name]()
  if (changed) addRepaired(deps.file, name)
  return changed
}

/** After a repair that failed, how long the timer leaves it alone, so it does not try every minute. */
export const RETRY_MS = 15 * 60_000

/**
 * The timer's repairs besides `heal`, as a function to call each minute; `now` reads the settings
 * again each time. A repair acts only when something is missing, so most minutes change nothing.
 */
export function repairsByItself(
  now: () => Repairs,
  log: (line: string) => void
): () => Promise<void> {
  const failedAt = new Map<Repair, number>()
  return async () => {
    const deps = now()
    for (const name of BY_ITSELF) {
      if (deps.updating()) return
      const failed = failedAt.get(name)
      if (failed !== undefined && deps.file.now() - failed < RETRY_MS) continue
      try {
        if (await repair(deps, name)) log(`repaired: ${name}`)
        failedAt.delete(name)
      } catch (error) {
        failedAt.set(name, deps.file.now())
        log(
          `repair ${name} failed: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  }
}

export type ModelAgentDeps = {
  uid: number | undefined
  home: string
  exec: Exec
  files: { exists: (path: string) => boolean }
}

const launchctl = async (
  deps: Pick<ModelAgentDeps, "exec">,
  args: readonly string[]
): Promise<void> => {
  const run = await deps.exec("launchctl", args)
  if (run.code !== 0)
    throw new Error(
      `launchctl ${args[0]}: ${run.stderr.trim() || `exit ${run.code}`}`
    )
}

export const MODEL_NOT_INSTALLED =
  "com.eido.llama-server is not installed; run pnpm --filter @eido/infra llama install"
export const MODEL_OFF_MAC =
  "llama-server runs under launchd, on macOS only so far (#629)"

/** Loads the agent, or starts it when launchd has it but does not run it; undefined without one. */
async function startAgent(
  deps: ModelAgentDeps,
  uid: number,
  label: Label
): Promise<boolean | undefined> {
  const printed = await deps.exec("launchctl", printArgs(uid, label))
  if (printed.code === 0) {
    if (parsePrint(printed.stdout).state === "running") return false
    await launchctl(deps, kickstartArgs(uid, label))
    return true
  }
  const { plistPath } = layout(deps.home, label)
  if (!deps.files.exists(plistPath)) return undefined
  await launchctl(deps, bootstrapArgs(uid, plistPath))
  return true
}

/** Starts llama-server, and the second, smaller one where it is installed. */
export async function startModel(deps: ModelAgentDeps): Promise<boolean> {
  const { uid } = deps
  if (uid === undefined) throw new RepairRefused("unavailable", MODEL_OFF_MAC)
  const main = await startAgent(deps, uid, LABEL)
  if (main === undefined)
    throw new RepairRefused("unavailable", MODEL_NOT_INSTALLED)
  return (await startAgent(deps, uid, SMALL_LABEL)) === true || main
}
