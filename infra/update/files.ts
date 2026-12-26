// The few file operations an update stands on. Each either happens whole or not at all, and is on
// the disk when it returns, so a power cut never leaves half a journal or a link to nowhere.
import { randomBytes } from "node:crypto"
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"

import {
  currentVersion,
  versionDir,
  type AppLayout,
  type PathFacts,
} from "./layout.ts"

/** A full disk, as Node says it of a file. */
export const isFull = (error: unknown): boolean =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOSPC" || error.code === "EDQUOT")

/** Makes what was written to a file, or the names in a directory, survive a power cut. */
export function syncPath(path: string): void {
  const file = openSync(path, "r")
  try {
    fsyncSync(file)
  } finally {
    closeSync(file)
  }
}

export function look(path: string): PathFacts | undefined {
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    return undefined
  }
  return {
    kind: stat.isSymbolicLink()
      ? "link"
      : stat.isDirectory()
        ? "directory"
        : stat.isFile()
          ? "file"
          : "other",
    uid: stat.uid,
    mode: stat.mode & 0o777,
    ...(stat.isSymbolicLink() ? { target: readlinkSync(path) } : {}),
  }
}

export const readText = (path: string): string | undefined =>
  existsSync(path) ? readFileSync(path, "utf8") : undefined

function writeTemp(path: string, text: string): string {
  const temp = join(
    dirname(path),
    `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`
  )
  const file = openSync(temp, "wx", 0o600)
  try {
    writeFileSync(file, text)
    fsyncSync(file)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  } finally {
    closeSync(file)
  }
  return temp
}

/** Replaces `path` with `text` at mode 0600. */
export function writeWhole(path: string, text: string): void {
  const temp = writeTemp(path, text)
  try {
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
  // Windows cannot sync a directory, and has no need to: NTFS keeps a journal of names.
  if (process.platform !== "win32") syncPath(dirname(path))
}

/** Creates `path` with `text`; false, and nothing written, when it is already there. */
export function createWhole(path: string, text: string): boolean {
  const temp = writeTemp(path, text)
  try {
    linkSync(temp, path)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      return false
    throw error
  } finally {
    rmSync(temp, { force: true })
  }
  syncPath(dirname(path))
  return true
}

/** Makes the directories of `app/`, private; `appProblem` says whether they can be trusted. */
export function makeApp(layout: AppLayout): void {
  for (const path of [layout.app, layout.versions, layout.backup])
    mkdirSync(path, { recursive: true, mode: 0o700 })
}

/** Points `current` at a version, or removes it, in one step. */
export function pointCurrent(
  layout: AppLayout,
  commit: string | undefined
): void {
  if (commit === undefined) rmSync(layout.current, { force: true })
  else {
    if (look(versionDir(layout, commit))?.kind !== "directory")
      throw new Error(`there is no version ${commit}`)
    const temp = join(
      layout.app,
      `.current.${randomBytes(6).toString("hex")}.tmp`
    )
    symlinkSync(`versions/${commit}`, temp)
    renameSync(temp, layout.current)
  }
  syncPath(layout.app)
}

export const installedVersion = (
  layout: AppLayout,
  uid: number
): string | undefined => currentVersion(layout, look, uid)
