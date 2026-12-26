// Where versions come from: eido's public repository on GitHub, or for the terminal a checkout on
// this Mac. A version is named by its commit, whose name is the hash of everything in it, so the
// commit the owner approved is the only code that can end up under that name.
//
// git runs with none of the owner's settings: no config file, credential, key, hook, prompt or
// other protocol, and only against the one address below. It is not telemetry: the request says
// nothing about the owner or this Mac (GitHub sees the IP address and git's version).
import { chmodSync } from "node:fs"

import { versionDir, isCommit, type AppLayout } from "./layout.ts"

export type RunResult = { code: number; stdout: string; stderr: string }
export type RunOptions = {
  cwd?: string
  /** The whole environment of the command; nothing is inherited. */
  env: Readonly<Record<string, string>>
  /** Time the Mac is awake; the command and what it started are ended after it. */
  timeoutMs: number
  signal?: AbortSignal
  /** More output than this fails the command. */
  maxBytes?: number
}
export type Run = (
  command: string,
  args: readonly string[],
  options: RunOptions
) => Promise<RunResult>

/** Not a setting: whoever could change it would choose the code eido runs. */
export const PROJECT_REMOTE = {
  url: "https://github.com/mgwedd/eido.git",
  protocol: "https",
} as const
export type Remote = { url: string; protocol: "https" | "file" }

/** The file a version has once it knows this kind of update. */
export const ENGINE_FILE = "infra/update/run.ts"

const MAIN = "refs/eido/main"
const CHECKOUT = "refs/eido/checkout"
const FETCH_MS = 10 * 60_000
const LOCAL_MS = 2 * 60_000

export type SourceDeps = {
  run: Run
  layout: AppLayout
  /** PATH alone: where git is. */
  path: string
  remote?: Remote
  /** Deletes a directory tree inside `app/`. */
  removeTree: (path: string) => void
  /** Deletes lock files in the mirror that are too old to be anyone's: a git that was cut off left them. */
  clearStaleLocks: () => void
}

/** The arguments before git's own, and its whole environment. */
export function gitCommand(
  layout: AppLayout,
  path: string,
  protocol: Remote["protocol"]
): { args: string[]; env: Record<string, string> } {
  const settings = {
    "core.hooksPath": "/dev/null",
    "core.fsmonitor": "false",
    "credential.helper": "",
    "protocol.allow": "never",
    [`protocol.${protocol}.allow`]: "always",
    "gc.auto": "0",
    "maintenance.auto": "false",
    // One synced pack for each fetch, so a power cut never leaves half of a commit.
    "fetch.unpackLimit": "1",
    "core.fsync": "all",
    "http.lowSpeedLimit": "1000",
    "http.lowSpeedTime": "60",
    "advice.detachedHead": "false",
  }
  return {
    args: Object.entries(settings).flatMap(([key, value]) => [
      "-c",
      `${key}=${value}`,
    ]),
    env: {
      PATH: path,
      // git's http library reads ~/.netrc, and git its config, from here: there is neither.
      HOME: layout.app,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: protocol,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
      LC_ALL: "C",
    },
  }
}

export function createSource(deps: SourceDeps) {
  const { layout } = deps
  const remote = deps.remote ?? PROJECT_REMOTE

  const git = async (
    args: readonly string[],
    options: {
      protocol?: Remote["protocol"]
      timeoutMs?: number
      signal?: AbortSignal
      maxBytes?: number
    } = {}
  ): Promise<RunResult> => {
    const base = gitCommand(
      layout,
      deps.path,
      options.protocol ?? remote.protocol
    )
    return await deps.run("git", [...base.args, ...args], {
      env: base.env,
      timeoutMs: options.timeoutMs ?? LOCAL_MS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    })
  }
  const inRepo = (...args: string[]) => ["--git-dir", layout.repo, ...args]
  /** The output of a git command in the mirror that must work. */
  const read = async (
    args: readonly string[],
    maxBytes?: number
  ): Promise<string> => {
    const run = await git(
      inRepo(...args),
      maxBytes === undefined ? {} : { maxBytes }
    )
    if (run.code !== 0)
      throw new Error(
        `git ${args[0] ?? ""} failed: ${run.stderr.trim() || `exit ${String(run.code)}`}`
      )
    return run.stdout
  }

  const prepare = async (): Promise<void> => {
    const made = await git([
      "init",
      "--quiet",
      "--bare",
      "--template=",
      layout.repo,
    ])
    if (made.code !== 0)
      throw new Error(`git init failed: ${made.stderr.trim()}`)
    deps.clearStaleLocks()
  }

  const has = async (commit: string): Promise<boolean> =>
    (await git(inRepo("cat-file", "-e", `${commit}^{commit}`))).code === 0

  /** Why the version's directory is not exactly its commit; undefined when it is. */
  const problemWith = async (commit: string): Promise<string | undefined> => {
    const dir = versionDir(layout, commit)
    const head = await git(["-C", dir, "rev-parse", "HEAD"])
    if (head.code !== 0 || head.stdout.trim() !== commit)
      return `${dir} is not at its commit`
    const status = await git([
      "-C",
      dir,
      "status",
      "--porcelain",
      "--untracked-files=all",
    ])
    return status.code !== 0 || status.stdout.trim() !== ""
      ? `${dir} is not exactly its commit`
      : undefined
  }

  return {
    /** Brings the newest `main`; false when GitHub cannot be reached. A rewritten `main` replaces the old. */
    async fetchMain(signal?: AbortSignal): Promise<boolean> {
      await prepare()
      const run = await git(
        inRepo(
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          remote.url,
          `+refs/heads/main:${MAIN}`
        ),
        {
          timeoutMs: FETCH_MS,
          ...(signal === undefined ? {} : { signal }),
        }
      )
      return run.code === 0
    },

    /** Brings `commits` from the checkout at `path`; false when it does not have one of them. */
    async fetchFromCheckout(
      path: string,
      commits: readonly string[]
    ): Promise<boolean> {
      await prepare()
      for (const commit of commits) {
        if (!isCommit(commit)) return false
        if (await has(commit)) continue
        const run = await git(
          inRepo(
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            "--no-recurse-submodules",
            "--update-shallow",
            path,
            `+${commit}:${CHECKOUT}/${commit}`
          ),
          { protocol: "file", timeoutMs: FETCH_MS }
        )
        if (run.code !== 0 || !(await has(commit))) return false
      }
      return true
    },

    has,

    async main(): Promise<string | undefined> {
      const run = await git(inRepo("rev-parse", "--verify", "--quiet", MAIN))
      const commit = run.stdout.trim()
      return run.code === 0 && isCommit(commit) ? commit : undefined
    },

    /** Whether `older` is in the history of `newer`; false when the mirror lacks either. */
    async isAncestor(older: string, newer: string): Promise<boolean> {
      const run = await git(inRepo("merge-base", "--is-ancestor", older, newer))
      return run.code === 0
    },

    /** The commits `main` gained since `from`, newest first. */
    async newer(from: string, limit: number): Promise<string[]> {
      const out = await read([
        "rev-list",
        "--first-parent",
        `--max-count=${String(limit)}`,
        `${from}..${MAIN}`,
      ])
      return out.split("\n").filter(isCommit)
    },

    /** The subject lines between the two versions, newest first. */
    async subjects(from: string, to: string): Promise<string[]> {
      const out = await read(
        ["log", "--no-merges", "--format=%s", `${from}..${to}`],
        8 * 1024 * 1024
      )
      return out.split("\n").filter((line) => line !== "")
    },

    /** The file names directly in `dir` at `commit`. */
    async names(commit: string, dir: string): Promise<string[]> {
      const out = await read([
        "ls-tree",
        "-z",
        "--name-only",
        commit,
        `${dir}/`,
      ])
      return out
        .split("\0")
        .filter((name) => name !== "")
        .map((name) => name.slice(dir.length + 1))
    },

    /** A file at `commit`; undefined when it is not there or is larger than `maxBytes`. */
    async file(
      commit: string,
      path: string,
      maxBytes: number
    ): Promise<string | undefined> {
      const size = await git(inRepo("cat-file", "-s", `${commit}:${path}`))
      if (size.code !== 0 || !(Number(size.stdout.trim()) <= maxBytes))
        return undefined
      return await read(["cat-file", "blob", `${commit}:${path}`])
    },

    /** Whether a version can be tried and gone back from: it has the code for it. */
    async updatable(commit: string): Promise<boolean> {
      return (
        (await git(inRepo("cat-file", "-e", `${commit}:${ENGINE_FILE}`)))
          .code === 0
      )
    },

    /** Whether anything under `paths` differs between the two versions. */
    async differs(
      from: string,
      to: string,
      paths: readonly string[]
    ): Promise<boolean> {
      const run = await git(
        inRepo("diff", "--quiet", "--no-ext-diff", from, to, "--", ...paths)
      )
      return run.code !== 0
    },

    /**
     * A directory that holds exactly `commit`, made new in the place of what is there, so never for
     * the version `current` names. Throws when it is not exactly that commit.
     */
    async addVersion(commit: string, signal?: AbortSignal): Promise<void> {
      const dir = versionDir(layout, commit)
      deps.removeTree(dir)
      await git(inRepo("worktree", "prune"))
      const added = await git(
        inRepo("worktree", "add", "--quiet", "--detach", dir, commit),
        signal === undefined ? {} : { signal }
      )
      if (added.code !== 0)
        throw new Error(`git worktree failed: ${added.stderr.trim()}`)
      // Git goes by the shell's umask, and a version that others can write to is never run.
      chmodSync(dir, 0o700)
      const problem = await problemWith(commit)
      if (problem !== undefined) throw new Error(problem)
    },

    problemWith,

    /** Forgets a version whose directory is gone. */
    async prune(): Promise<void> {
      await git(inRepo("worktree", "prune"))
    },
  }
}
export type Source = ReturnType<typeof createSource>
