// `bin.ts` in a checkout runs what is installed: once an update has put a version in place, the
// checkout is only where new code comes from, and a command run there has to match the eido that
// runs. So bin.ts gives the same arguments to the installed version's bin.ts. A version directory
// never hands over, so this cannot go round in a circle. Loads nothing that needs node_modules.
import { posix } from "node:path"
import { parseEnv } from "node:util"

import { versionOf, type AppLayout } from "./layout.ts"

/** What stays with the code it was called from: development, and what puts a version in. */
const OWN: ReadonlySet<string> = new Set(["dev", "update", "trial"])

export type Route =
  /** The installed version's bin.ts. */
  | "installed"
  /** `stack update`, from here. */
  | "update"
  /** The stack CLI of this code. */
  | "own"

export function routeOf(input: {
  argv: readonly string[]
  repoRoot: string
  platform: string
  /** `EIDO_STACK_PLANE=split` keeps its own way of updating. */
  split: boolean
  /** The installed version, or undefined when nothing is installed. */
  current: () => string | undefined
}): Route {
  const [command, ...rest] = input.argv
  if (command === undefined || OWN.has(command))
    return command === "update" ? "update" : "own"
  if (
    input.platform === "win32" ||
    input.split ||
    versionOf(input.repoRoot) !== undefined ||
    (command === "doctor" && rest.includes("--here"))
  )
    return "own"
  if (input.current() !== undefined) return "installed"
  // Starting a checkout's new code again in place is what an update is for.
  return command === "restart" ? "update" : "own"
}

/** Whether the environment, or `stack.env` under it, selects the split plane. */
export function isSplitPlane(
  env: Readonly<Record<string, string | undefined>>,
  stackEnv: string | undefined
): boolean {
  const own = env["EIDO_STACK_PLANE"]
  return (
    (own === undefined
      ? parseEnv(stackEnv ?? "")["EIDO_STACK_PLANE"]
      : own) === "split"
  )
}

export const installedBin = (layout: AppLayout): string =>
  posix.join(layout.current, "infra", "stack", "bin.ts")
