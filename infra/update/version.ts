// The mark a finished version directory carries: which web settings its build was made with. A
// directory without it was cut off and is made again, never run.
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs"
import { join } from "node:path"

import { WEB_LIVE_DIR } from "../stack/web-build.ts"
import { readText, writeWhole } from "./files.ts"
import { versionOf } from "./layout.ts"

/** Inside node_modules, which git ignores, so the directory still is exactly its commit. */
const markOf = (dir: string): string => join(dir, "node_modules", ".eido-built")

const webEnvOf = (dir: string): string => join(dir, "apps", "web", ".env.local")

/** The build bakes a few of these settings in, so a change to them needs a new one. */
export const webSettings = (webEnv: string): string =>
  createHash("sha256")
    .update(readText(webEnv) ?? "")
    .digest("hex")

/** Marks `dir` as finished. `settings` are `webSettings` from before the build began to read them. */
export const markBuilt = (dir: string, settings: string): void =>
  writeWhole(markOf(dir), `${settings}\n`)

export const markUnfinished = (dir: string): void =>
  rmSync(markOf(dir), { force: true })

/** Whether `dir` was built to its end, whatever the web settings were then: it can run. */
export const isFinished = (dir: string): boolean =>
  /^[0-9a-f]{64}$/.test(readText(markOf(dir))?.trim() ?? "")

/** The packages a start runs, whose own packages it needs. */
const PARTS = ["infra", "packages/gate", "packages/core", "apps/web"] as const

/** The names under `dependencies` in the package.json at `path`; none when it cannot be read. */
function dependencies(path: string): string[] {
  try {
    const value: unknown = JSON.parse(readText(path) ?? "")
    if (typeof value !== "object" || value === null) return []
    const found: unknown = Reflect.get(value, "dependencies")
    return typeof found === "object" && found !== null ? Object.keys(found) : []
  } catch {
    return []
  }
}

/**
 * Whether what a start of `dir` needs beside its commit's own files is there: every package its
 * parts name, and the web app's build once there was one. Somebody who frees room on the disk, or a
 * program that cleans up, can take these away while eido runs, and it notices at the next start.
 */
export const hasParts = (dir: string): boolean =>
  existsSync(join(dir, "infra", "stack", "bin.ts")) &&
  PARTS.every((part) =>
    dependencies(join(dir, part, "package.json")).every((name) =>
      existsSync(join(dir, part, "node_modules", name))
    )
  ) &&
  (!isFinished(dir) || existsSync(join(dir, "apps", "web", WEB_LIVE_DIR)))

/**
 * Where the runner is started from by code at `repoRoot`: there, unless that is a version which is not
 * whole. It is being made again then, and `current` names a whole one until that is done.
 */
export const runnerRoot = (repoRoot: string, current: string): string =>
  versionOf(repoRoot) === undefined ||
  (isFinished(repoRoot) && hasParts(repoRoot))
    ? repoRoot
    : current

/** Whether `dir` was built to its end, with the web settings as they are now. */
export const isBuilt = (dir: string, webEnv: string): boolean =>
  readText(markOf(dir))?.trim() === webSettings(webEnv)

/**
 * Whether the code at `repoRoot` starts on the build it has. A version whose web settings changed
 * builds once more, but not while an update runs: a version that is gone back to starts as it was.
 */
export const isPrebuilt = (
  repoRoot: string,
  webEnv: string,
  updating: boolean
): boolean =>
  versionOf(repoRoot) !== undefined &&
  (isBuilt(repoRoot, webEnv) || (updating && isFinished(repoRoot)))

/** Links the version's web app to the one settings file, which may not be there yet. */
export function linkWebEnv(dir: string, webEnv: string): void {
  const link = webEnvOf(dir)
  rmSync(link, { force: true })
  symlinkSync(webEnv, link)
}

/** Takes the checkout's web settings over the first time; the checkout keeps its own file. */
export function adoptWebEnv(checkout: string, webEnv: string): void {
  const own = webEnvOf(checkout)
  try {
    if (readText(webEnv) !== undefined || !lstatSync(own).isFile()) return
  } catch {
    return
  }
  writeWhole(webEnv, readFileSync(own, "utf8"))
}
