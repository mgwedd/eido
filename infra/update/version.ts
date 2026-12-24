// The mark a finished version directory carries: which web settings its build was made with. A
// directory without it was cut off and is made again, never run.
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { join } from "node:path"

import { readText, writeWhole } from "./files.ts"
import { versionOf } from "./layout.ts"

/** Inside node_modules, which git ignores, so the directory still is exactly its commit. */
const markOf = (dir: string): string =>
  join(dir, "node_modules", ".eido-built")

const webEnvOf = (dir: string): string =>
  join(dir, "apps", "web", ".env.local")

/** The build bakes a few of these settings in, so a change to them needs a new one. */
const digest = (webEnv: string): string =>
  createHash("sha256")
    .update(readText(webEnv) ?? "")
    .digest("hex")

export const markBuilt = (dir: string, webEnv: string): void =>
  writeWhole(markOf(dir), `${digest(webEnv)}\n`)

/** Whether `dir` was built to its end, with the web settings as they are now. */
export const isBuilt = (dir: string, webEnv: string): boolean =>
  readText(markOf(dir))?.trim() === digest(webEnv)

/** Whether the code at `repoRoot` is an installed version that needs no build to start. */
export const isPrebuilt = (repoRoot: string, webEnv: string): boolean =>
  versionOf(repoRoot) !== undefined && isBuilt(repoRoot, webEnv)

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
