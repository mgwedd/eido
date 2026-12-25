// What the helper installers share: putting a helper's place and pin into the stack's settings, so
// nobody copies lines by hand, running a stack command, and choosing the sources to build from.
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  renameSync,
  rmSync,
} from "node:fs"
import path from "node:path"
import {
  applyStackSettings,
  readStackSettings,
  stackSettingsPath,
  validateSettings,
  writeStackSettings,
  type SettingsFiles,
  type StackSettings,
} from "../infra/stack/settings.ts"
import {
  logDirOf,
  planeOf,
  stackDirOf,
  type Env,
  type Platform,
} from "../infra/stack/config.ts"
import { installedVersion } from "../infra/update/files.ts"
import { isSplitPlane, routeOf } from "../infra/update/hand-over.ts"
import { appLayout, versionDir } from "../infra/update/layout.ts"

export type StackHere = {
  files: SettingsFiles
  env: Env
  home: string
  platform: Platform
  /** Runs `infra/stack/bin.ts` with these arguments and returns its exit code. */
  stack: (args: readonly string[]) => number
}

type SettingsHere = Pick<StackHere, "files" | "env" | "home" | "platform">

const savedSettings = ({ files, env, home, platform }: SettingsHere) =>
  readStackSettings(files, stackSettingsPath(env, home, platform), platform)

/** Whether the plane runs the gate here; throws when the settings that say so cannot be read. */
export const isPlaneSplit = (here: SettingsHere): boolean =>
  planeOf(applyStackSettings(here.env, savedSettings(here))) === "split"

/**
 * The settings a helper is pinned in; undefined when no stack is set up here, or its gate is the
 * plane's, which reads its settings elsewhere (infra/plane-split.md). Throws when they cannot be
 * read: an installer asks before it builds anything, since it could not save the pin either.
 */
export function pinnedSettings(here: SettingsHere): StackSettings | undefined {
  const { files, env, home, platform } = here
  if (files.stat(stackSettingsPath(env, home, platform)) === undefined)
    return undefined
  return isPlaneSplit(here) ? undefined : savedSettings(here)
}

/** Writes `pins` into stack.env. False, with nothing changed, when no stack here takes them. */
export function pinHelper(
  here: SettingsHere,
  pins: Readonly<Record<string, string>>
): boolean {
  const { files, env, home, platform } = here
  const saved = pinnedSettings(here)
  if (saved === undefined) return false
  writeStackSettings(
    files,
    stackSettingsPath(env, home, platform),
    validateSettings({ ...saved, ...pins }),
    platform
  )
  return true
}

/**
 * Puts `source` at `target` in one step, then runs `pin`. When that throws, the binary from before is
 * put back: the gate starts only with the helper that is pinned.
 */
export function placeBinary(
  source: string,
  target: string,
  mode: number,
  pin: () => void
): void {
  // Copied beside the target and renamed, so nobody runs a half-written binary. What an earlier run
  // that failed left there can be read-only, so it goes first.
  const [staged, before] = [`${target}.new`, `${target}.before`]
  rmSync(staged, { force: true })
  copyFileSync(source, staged)
  chmodSync(staged, mode)
  rmSync(before, { force: true })
  if (existsSync(target)) linkSync(target, before)
  renameSync(staged, target)
  try {
    pin()
  } catch (error) {
    if (existsSync(before)) renameSync(before, target)
    else rmSync(target, { force: true })
    throw error
  }
  rmSync(before, { force: true })
}

/** The real `stack` command of the checkout at `repoRoot`. */
export const stackCommand =
  (repoRoot: string): StackHere["stack"] =>
  (args) =>
    spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        path.join(repoRoot, "infra/stack/bin.ts"),
        ...args,
      ],
      { cwd: repoRoot, stdio: "inherit" }
    ).status ?? 1

/**
 * Where a helper's sources are: in the version of eido that is installed, once an update has put one
 * in place. This checkout stays behind it, and the doctor would call what it builds too old.
 */
export function sourceRoot(
  repoRoot: string,
  here: Pick<StackHere, "env" | "home" | "platform" | "files"> & {
    uid: number | undefined
  }
): string {
  const { env, home, platform, files, uid } = here
  const layout = appLayout(
    stackDirOf(platform, env, home),
    logDirOf(platform, env, home)
  )
  const current = () =>
    uid === undefined ? undefined : installedVersion(layout, uid)
  const route = routeOf({
    argv: ["helper"],
    repoRoot,
    platform,
    split: isSplitPlane(
      env,
      files.read(stackSettingsPath(env, home, platform))
    ),
    current,
  })
  const version = route === "installed" ? current() : undefined
  return version === undefined ? repoRoot : versionDir(layout, version)
}
