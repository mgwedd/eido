// Whether a newer eido waits (doctor's `update` check): code that was pulled but does not run yet,
// dependencies the last install did not cover, and a newer `main` on GitHub.
//
// The GitHub question is one read-only `git ls-remote` of this public repository's `main`, the
// first half of the `git pull` the owner would run next. It is not telemetry: it goes only to the
// repository eido came from, says nothing about the owner, this Mac or how eido is used (GitHub
// sees what it sees of any git client, the IP address and git's version), and its answer stays
// here. It is still a request that leaves this Mac, so it is the owner's to turn on: it is asked only
// with `EIDO_UPDATE_CHECK=1`, at most once a day, when the owner opens doctor or the Admin page, and
// never on a timer. The other two are read on this Mac and need no setting.
import {
  pathsFor,
  runFilePath,
  type Env,
  type Platform,
  type StackConfig,
} from "./config.ts"
import type { Exec } from "./ports.ts"

export type UpdateDeps = {
  platform: Platform
  env: Env
  repoRoot: string
  exec: Exec
  now: () => number
  files: {
    exists: (path: string) => boolean
    read: (path: string) => string | undefined
    write: (path: string, text: string) => void
  }
  /** The commit GitHub's `main` is at; undefined when it cannot be told within a few seconds. */
  remoteMain: () => Promise<string | undefined>
}

/** What an update check found; `command` runs the update, absent when there is none to run. */
export type UpdateFinding = { summary: string; command?: string }

const DAY_MS = 24 * 60 * 60_000
/** After an ask that got no answer, such as one made offline. */
const RETRY_MS = 60 * 60_000

const COMMIT = /^[0-9a-f]{40}$/
const short = (commit: string): string => commit.slice(0, 7)

/** The public address of a GitHub remote, so asking it needs no SSH key or stored password; others are undefined. */
export function publicRemote(url: string): string | undefined {
  const path =
    /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
      url.trim()
    )?.[1]
  return path === undefined ? undefined : `https://github.com/${path}.git`
}

/**
 * `git ls-remote` of `url`'s `main`. It goes to `url` itself over https, without the owner's SSH key
 * or git's stored passwords: a git config that rewrites GitHub addresses would otherwise use the key
 * or put a token in the address, and a repository that is not public would open a password prompt.
 */
export function remoteMainCommand(url: string): {
  args: string[]
  env: Record<string, string>
} {
  return {
    args: [
      "-c",
      "credential.helper=",
      // The longest matching rewrite wins, and none is longer than the whole address.
      "-c",
      `url.${url}.insteadOf=${url}`,
      "-c",
      "protocol.allow=never",
      "-c",
      "protocol.https.allow=always",
      "ls-remote",
      url,
      "refs/heads/main",
    ],
    env: {
      // Unlike protocol.allow, this also overrules a protocol.ssh.allow in the owner's config.
      GIT_ALLOW_PROTOCOL: "https",
      GIT_TERMINAL_PROMPT: "0",
      // Set and empty: git then runs no askpass program, core.askPass included.
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
    },
  }
}

type Asked = { askedAt: number; commit: string | null }

function parseAsked(text: string | undefined): Asked | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "")
    if (typeof value !== "object" || value === null) return undefined
    const { askedAt, commit } = value as Record<string, unknown>
    if (typeof askedAt !== "number") return undefined
    if (commit === null) return { askedAt, commit }
    return typeof commit === "string" && COMMIT.test(commit)
      ? { askedAt, commit }
      : undefined
  } catch {
    return undefined
  }
}

/**
 * GitHub's `main` as last read, asking again when that is a day old. `wait` waits for a new answer
 * (doctor in the terminal); otherwise it is kept for the next look, so the Admin page never waits.
 */
async function remoteCommit(
  deps: UpdateDeps,
  config: StackConfig,
  wait: boolean
): Promise<string | undefined> {
  if (deps.env["EIDO_UPDATE_CHECK"] !== "1") return undefined
  const path = runFilePath(config, "update-check.json")
  const last = parseAsked(deps.files.read(path))
  const age = last === undefined ? Infinity : deps.now() - last.askedAt
  const known = last?.commit ?? undefined
  // A clock set back leaves a time in the future, which counts as old.
  if (age >= 0 && age < (known === undefined ? RETRY_MS : DAY_MS)) return known
  const ask = async (): Promise<string | undefined> => {
    try {
      const commit = await deps.remoteMain()
      deps.files.write(
        path,
        `${JSON.stringify({ askedAt: deps.now(), commit: commit ?? null } satisfies Asked)}\n`
      )
      return commit
    } catch {
      return undefined
    }
  }
  const answer = ask()
  return wait ? await answer : known
}

/** Whether an update waits, and the one command that puts it in place. Never throws and never fails. */
export async function findUpdate(
  deps: UpdateDeps,
  config: StackConfig,
  options: { running: boolean; wait: boolean }
): Promise<UpdateFinding> {
  const join = (...parts: string[]) => pathsFor(deps.platform).join(...parts)
  const git = async (...args: string[]) =>
    await deps.exec("git", ["-C", deps.repoRoot, ...args])
  const line = (run: { code: number; stdout: string }) =>
    run.code === 0 ? run.stdout.trim() : undefined
  const head = line(await git("rev-parse", "HEAD"))
  if (head === undefined || head === "")
    return { summary: "this is not a git checkout, so updates are not checked" }

  const waiting: string[] = []
  const running = deps.files.read(runFilePath(config, "running-commit"))?.trim()
  if (options.running && running !== undefined && running !== head)
    waiting.push(
      `Pulled but not running yet: this checkout is at ${short(head)}, eido runs ${short(running)}`
    )
  const wanted = deps.files.read(join(deps.repoRoot, "pnpm-lock.yaml"))
  const installed = deps.files.read(
    join(deps.repoRoot, "node_modules", ".pnpm", "lock.yaml")
  )
  if (wanted !== undefined && installed !== undefined && wanted !== installed)
    waiting.push("Dependencies out of date")

  // On another branch, `git pull` would not bring what is new on main.
  const onMain = line(await git("rev-parse", "--abbrev-ref", "HEAD")) === "main"
  const remote = onMain
    ? await remoteCommit(deps, config, options.wait)
    : undefined
  // Fails too when this clone has never seen the commit, which is what a newer one looks like.
  const newer =
    remote !== undefined &&
    (await git("merge-base", "--is-ancestor", remote, "HEAD")).code !== 0
  if (newer) waiting.push("A newer version is on GitHub")

  if (waiting.length === 0)
    return {
      summary: `${options.running && running !== undefined ? "running" : "this checkout is at"} ${short(head)}${remote === undefined ? "" : ", the newest on GitHub"}`,
    }
  const quoted =
    deps.platform === "win32"
      ? `"${deps.repoRoot}"`
      : `'${deps.repoRoot.replaceAll("'", `'\\''`)}'`
  return {
    summary: waiting.join(". "),
    command: `cd ${quoted} && ${newer ? "git pull && " : ""}pnpm stack:update`,
  }
}
