// `pnpm stack:update` (ADR 0025): installs the commit this checkout is at, through the same runner
// the app uses. Whoever has a terminal on the Mac can change eido anyway, so there is no passkey
// and no question to GitHub. The runner works in a process of its own; this shows what it says and
// waits, so closing the window, or Ctrl-C once eido is being replaced, interrupts nothing.
import { randomBytes } from "node:crypto"

import type { Exec } from "../stack/ports.ts"
import type { Journal, UpdateLast, Why } from "./journal.ts"
import { versionOf } from "./layout.ts"
import { newsBetween } from "./notes.ts"
import type { Source } from "./source.ts"
import { tidied, type UpdateState } from "./state.ts"

export type TerminalDeps = {
  repoRoot: string
  exec: Exec
  now: () => number
  sleep: (ms: number) => Promise<void>
  state: () => UpdateState
  /** The version that runs, installed or not. */
  running: () => Promise<string | undefined>
  source: Pick<
    Source,
    "fetchFromCheckout" | "isAncestor" | "names" | "file" | "updatable"
  >
  /** False when a journal is there already. */
  createJournal: (journal: Journal) => boolean
  /** Starts the runner; its process id. */
  startRunner: (fresh: boolean) => number
  alive: (pid: number) => boolean
  /** Asks the runner to stop, which it does while nothing has been changed yet. */
  askToStop: (pid: number) => void
  /** Calls the handler on each Ctrl-C. */
  onInterrupt: (handler: () => void) => void
  log: {
    size: () => number
    from: (offset: number) => string
  }
  /** Restarts the installed version on the build it has. */
  restartInstalled: () => Promise<number>
  write: (text: string) => void
  out: (line: string) => void
  err: (line: string) => void
}

export const short = (commit: string): string => commit.slice(0, 7)
const POLL_MS = 250
/** A runner that died is started again by its parent within this time. */
const GONE_MS = 5_000
const MAX_FILES = 10
/** Removing an old version, and starting the model's server again after an update that changed it. */
const TIDY_MS = 60_000

export const newJournal = (
  input: Omit<Journal, "format" | "id" | "phase">
): Journal => ({
  format: 1,
  id: randomBytes(16).toString("hex"),
  phase: "getting",
  ...input,
})

const WHY: Record<Why, string> = {
  download_failed: "it could not be downloaded",
  build_failed: "it could not be built",
  mac_restarted: "the Mac restarted meanwhile",
  did_not_start: "it did not start",
  database_failed: "it could not open the databases",
  did_not_answer: "it did not answer",
  disk_full: "the disk is full",
  stopped: "it was stopped",
  unknown: "of an unexpected error",
}

/** How an update ended, for the terminal, and the exit code. */
export function endingOf(last: UpdateLast): { line: string; code: number } {
  const because = last.why === undefined ? "" : ` because ${WHY[last.why]}`
  switch (last.result) {
    case "installed":
      return { line: `eido now runs ${short(last.commit)}.`, code: 0 }
    case "nothing_changed":
      // Not known which version ran before, so there was none to start again.
      if (last.from === last.commit)
        return {
          line: `${short(last.commit)} was not kept${because}. The databases are as they were. Run pnpm stack:status to see whether eido runs.`,
          code: 1,
        }
      return {
        line: `Nothing was changed${because}. eido is as it was.`,
        code: 1,
      }
    case "went_back":
      return {
        line: `${short(last.commit)} was not kept${because}. eido runs ${short(last.from)} again, and ${last.lost === true ? "everything you approved is there. What you asked, added or changed in the app while the new version ran was not kept" : "nothing was lost"}.`,
        code: 1,
      }
    case "stuck":
      return {
        line: `The update did not finish${because}. Run pnpm stack:doctor to see what to fix.`,
        code: 1,
      }
  }
}

/** Shows what the runner writes until the update is over; its exit code. */
async function follow(
  deps: TerminalDeps,
  pid: number,
  offset: number
): Promise<number> {
  let shown = offset
  const show = () => {
    const text = deps.log.from(shown)
    if (text === "") return
    shown += Buffer.byteLength(text)
    deps.write(text)
  }
  deps.onInterrupt(() => {
    const phase = deps.state().journal?.phase
    if (phase === "getting" || phase === "building") deps.askToStop(pid)
    else
      deps.out(
        "eido is being replaced, so this ends by itself. You can close this window."
      )
  })
  let goneAt: number | undefined
  for (;;) {
    show()
    const state = deps.state()
    if (state.journal === undefined) {
      show()
      const { last } = state.history
      if (last === undefined) return 1
      const { line, code } = endingOf(last)
      ;(code === 0 ? deps.out : deps.err)(line)
      return code
    }
    if (deps.alive(pid)) goneAt = undefined
    else {
      goneAt ??= deps.now()
      if (deps.now() - goneAt >= GONE_MS) {
        deps.err(
          "The update is not finished, and nothing starts until it is. eido tries again by itself; pnpm stack:update tries now."
        )
        return 1
      }
    }
    await deps.sleep(POLL_MS)
  }
}

async function git(
  deps: TerminalDeps,
  ...args: string[]
): Promise<string | undefined> {
  const run = await deps.exec("git", ["-C", deps.repoRoot, ...args])
  return run.code === 0 ? run.stdout.trim() : undefined
}

export async function terminalUpdate(
  args: readonly string[],
  deps: TerminalDeps
): Promise<number> {
  if (args.some((arg) => arg !== "--older") || args.length > 1) {
    deps.err("usage: stack update [--older]")
    return 2
  }
  const fail = (line: string): number => {
    deps.err(`FAIL: ${line}`)
    return 1
  }
  if (versionOf(deps.repoRoot) !== undefined)
    return fail("run pnpm stack:update from your checkout of eido")

  if (
    !(await tidied(
      { ...deps, startRunner: () => deps.startRunner(false) },
      TIDY_MS
    ))
  )
    return fail("the last update is still being cleaned up; try again shortly")
  let state = deps.state()
  if (state.running)
    return fail("an update is running already; pnpm stack:status shows eido")
  if (state.journal !== undefined) {
    deps.out("An earlier update was cut off. Finishing that first.")
    const offset = deps.log.size()
    await follow(deps, deps.startRunner(false), offset)
    state = deps.state()
    if (state.journal !== undefined) return 1
  }

  const commit = await git(deps, "rev-parse", "HEAD")
  if (commit === undefined || !/^[0-9a-f]{40}$/.test(commit))
    return fail("this is not a git checkout, so there is no version to install")
  const dirty = (await git(deps, "status", "--porcelain")) ?? ""
  if (dirty !== "") {
    const files = dirty.split("\n").map((line) => line.trim())
    deps.out(
      `Not committed, so left out: ${files.slice(0, MAX_FILES).join(", ")}${files.length > MAX_FILES ? ` and ${String(files.length - MAX_FILES)} more` : ""}`
    )
  }
  const from = await deps.running()
  if (state.current === commit) {
    deps.out(`eido already has ${short(commit)}; starting it again.`)
    return await deps.restartInstalled()
  }
  const known = [commit, ...(from === undefined ? [] : [from])]
  if (!(await deps.source.fetchFromCheckout(deps.repoRoot, known)))
    return fail(
      from === undefined
        ? "git could not read this checkout"
        : `this checkout does not have ${short(from)}, the version that runs, so eido could not go back to it; run git fetch first`
    )
  if (!(await deps.source.updatable(commit)))
    return fail(
      `${short(commit)} is from before eido could try a version and go back`
    )
  if (
    from !== undefined &&
    from !== commit &&
    !args.includes("--older") &&
    (await deps.source.isAncestor(commit, from))
  )
    return fail(
      `this checkout is at ${short(commit)}, which is older than ${short(from)}, the version that runs. Run git pull, or pnpm stack:update --older to go back on purpose`
    )

  const journal = newJournal({
    kind: "terminal",
    commit,
    ...(from === undefined ? {} : { from }),
    checkout: deps.repoRoot,
    startedAt: deps.now(),
    news:
      from === undefined ? [] : await newsBetween(deps.source, from, commit),
  })
  const offset = deps.log.size()
  if (!deps.createJournal(journal))
    return fail("an update was started at the same moment")
  if (from === undefined)
    deps.out(
      "It is not known which version ran before, so eido could not start it again if this one does not work. The databases are copied first."
    )
  deps.out(
    `Updating eido${from === undefined ? "" : ` from ${short(from)}`} to ${short(commit)}. It keeps running until the new version is built.`
  )
  return await follow(deps, deps.startRunner(true), offset)
}
