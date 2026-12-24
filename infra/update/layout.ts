// Where eido's own versions live on macOS and Linux (ADR 0024): `<stackDir>/app/` holds a bare
// mirror of the public repository, one directory per version and a `current` link to the one that
// runs. Changing version is one rename of that link, so there is never a moment without a whole
// version. Pure paths and the checks made before any of them is trusted.
import { posix } from "node:path"

const COMMIT = /^[0-9a-f]{40}$/
export const isCommit = (text: string): boolean => COMMIT.test(text)

export type AppLayout = {
  /** 0700, the owner's: everything below runs as the owner. */
  app: string
  repo: string
  versions: string
  current: string
  /** The update that runs now, or that was cut off (journal.ts). */
  journal: string
  /** What was looked up, how the last update ended, and which versions are kept (history.ts). */
  history: string
  /** Held by the runner for as long as it lives (lock.ts). */
  lock: string
  backup: string
  /** The sign-in settings of the web app; every version links to this one file. */
  webEnv: string
  log: string
}

export function appLayout(stackDir: string, logDir: string): AppLayout {
  const app = posix.join(stackDir, "app")
  return {
    app,
    repo: posix.join(app, "repo.git"),
    versions: posix.join(app, "versions"),
    current: posix.join(app, "current"),
    journal: posix.join(app, "update.json"),
    history: posix.join(app, "updates.json"),
    lock: posix.join(app, "update.lock"),
    backup: posix.join(app, "backup"),
    webEnv: posix.join(stackDir, "web.env.local"),
    log: posix.join(logDir, "update.log"),
  }
}

export const versionDir = (layout: AppLayout, commit: string): string => {
  if (!isCommit(commit)) throw new Error("a version is named by its commit")
  return posix.join(layout.versions, commit)
}

const VERSION_ROOT = /^(.*\/app)\/versions\/([0-9a-f]{40})$/

/** The commit of the version directory `repoRoot` is, or undefined for a checkout. */
export const versionOf = (repoRoot: string): string | undefined =>
  VERSION_ROOT.exec(repoRoot)?.[2]

/**
 * The path to write into a LaunchAgent for the code at `repoRoot`. Node resolves links, so code
 * started through `current` sees its version directory, which a later update removes; a LaunchAgent
 * must name `current` instead. A checkout is named as it is.
 */
export const stableRoot = (repoRoot: string): string => {
  const app = VERSION_ROOT.exec(repoRoot)?.[1]
  return app === undefined ? repoRoot : `${app}/current`
}

/** What `lstat` says of a path, and where it points when it is a link. */
export type PathFacts = {
  kind: "directory" | "file" | "link" | "other"
  uid: number
  mode: number
  target?: string
}
export type Look = (path: string) => PathFacts | undefined

/** Why a directory that code is run from cannot be trusted; undefined when it can, or is missing. */
function directoryProblem(
  look: Look,
  path: string,
  uid: number
): string | undefined {
  const facts = look(path)
  if (facts === undefined) return undefined
  if (facts.kind !== "directory")
    return facts.kind === "link"
      ? `${path} is a link`
      : `${path} is not a directory`
  if (facts.uid !== uid) return `${path} belongs to another user`
  if ((facts.mode & 0o022) !== 0) return `${path} can be changed by others`
  return undefined
}

/**
 * Why `app/` cannot be used, or undefined. Whoever can write there chooses the code eido runs, so
 * it must be the owner's own directory that nobody else can enter, and none of its parts a link.
 */
export function appProblem(
  layout: AppLayout,
  look: Look,
  uid: number
): string | undefined {
  const app = look(layout.app)
  if (app === undefined) return undefined
  for (const path of [
    layout.app,
    layout.versions,
    layout.repo,
    layout.backup,
  ]) {
    const problem = directoryProblem(look, path, uid)
    if (problem !== undefined) return problem
  }
  if ((app.mode & 0o077) !== 0)
    return `${layout.app} is open to other users; run: chmod 700 '${layout.app}'`
  return undefined
}

/** The version `current` names; undefined when nothing is installed yet. Throws when it is not to be trusted. */
export function currentVersion(
  layout: AppLayout,
  look: Look,
  uid: number
): string | undefined {
  const problem = appProblem(layout, look, uid)
  if (problem !== undefined) throw new Error(problem)
  const link = look(layout.current)
  if (link === undefined) return undefined
  const commit = /^versions\/([0-9a-f]{40})$/.exec(link.target ?? "")?.[1]
  if (link.kind !== "link" || commit === undefined)
    throw new Error(`${layout.current} does not point at a version of eido`)
  if (link.uid !== uid)
    throw new Error(`${layout.current} belongs to another user`)
  const dir = versionDir(layout, commit)
  const version = directoryProblem(look, dir, uid)
  if (version !== undefined) throw new Error(version)
  if (look(dir) === undefined)
    throw new Error(`${dir} is missing, and ${layout.current} points at it`)
  return commit
}
