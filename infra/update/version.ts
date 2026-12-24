// The mark a finished version directory carries: which web settings its build was made with. A
// directory without it was cut off and is made again, never run.
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { join } from "node:path"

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
