// What the helper installers share: putting a helper's place and pin into the stack's settings, so
// nobody copies lines by hand, running a stack command, and choosing the sources to build from.
import { spawnSync } from "node:child_process"
import path from "node:path"
import {
  applyStackSettings,
  readStackSettings,
  stackSettingsPath,
  validateSettings,
  writeStackSettings,
  type SettingsFiles,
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

/**
 * Writes `pins` into stack.env and has eido read them. False, with nothing changed, when no stack is
 * set up here, or its gate is the plane's, which reads its settings elsewhere (infra/plane-split.md).
 */
export function pinHelper(
  here: StackHere,
  pins: Readonly<Record<string, string>>
): boolean {
  const { files, env, home, platform } = here
  const file = stackSettingsPath(env, home, platform)
  if (files.stat(file) === undefined) return false
  const saved = readStackSettings(files, file, platform)
  if (planeOf(applyStackSettings(env, saved)) === "split") return false
  writeStackSettings(
    files,
    file,
    validateSettings({ ...saved, ...pins }),
    platform
  )
  return true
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
