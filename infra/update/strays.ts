// Parts of eido that run and that no pid file names any more, such as after a disk that was full or
// a start that was killed halfway. An update puts databases back, and a process that still has one
// open would write to a file that is gone, and take the new one's log of changes with it when it
// ends. So they are looked for by what started them, on eido's ports and in its databases.
import { existsSync } from "node:fs"

import type { Platform, ProcessSpec, StackConfig } from "../stack/config.ts"
import {
  describeListeners,
  listenersOn,
  parseLsof,
  type Exec,
  type Listener,
} from "../stack/ports.ts"
import { stopRecord, type StopDeps } from "../stack/supervise.ts"

/** The program every part that runs in the background is started by, and the group's leader. */
const STARTER = "infra/stack/log-pipe.ts"

/** The processes that have one of the files at `paths` open. */
export async function openedBy(
  exec: Exec,
  paths: readonly string[]
): Promise<Listener[]> {
  const there = paths.filter((path) => existsSync(path))
  if (there.length === 0) return []
  // Without -w, a disk lsof cannot look at would count as a failure.
  const run = await exec("lsof", ["-nPw", "-Fpc", "--", ...there])
  if (run.code !== 0 && run.stdout.trim() === "" && run.stderr.trim() !== "")
    throw new Error(`lsof failed: ${run.stderr.trim()}`)
  return parseLsof(run.stdout).filter(({ pid }) => pid !== process.pid)
}

/** Who has the databases at `paths` open, for the log; none when nobody has. */
export async function openElsewhere(
  exec: Exec,
  paths: readonly string[]
): Promise<string[]> {
  const holders = await openedBy(exec, paths)
  return holders.length === 0
    ? []
    : [`the databases, by ${describeListeners(holders)}`]
}

async function groupOf(exec: Exec, pid: number): Promise<number | undefined> {
  const run = await exec("ps", ["-o", "pgid=", "-p", String(pid)])
  const group = Number(run.stdout.trim())
  return run.code === 0 && Number.isSafeInteger(group) && group > 1
    ? group
    : undefined
}

/**
 * The groups whose leader is eido's starter from one of the versions in `versions`. One that was
 * started a moment ago has no port and no database open yet, and is found by this alone.
 */
async function startedFrom(exec: Exec, versions: string): Promise<number[]> {
  const run = await exec("ps", ["-axww", "-o", "pid=,args="])
  return run.stdout.split("\n").flatMap((line) => {
    const [, pid, args = ""] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? []
    return args.includes(`${versions}/`) && args.includes(`/${STARTER} `)
      ? [Number(pid)]
      : []
  })
}

/**
 * Stops what is eido's own among them, and leaves anybody else's program alone. On a port that takes
 * the program eido starts its parts by; a database of eido's is opened by its gate or core only.
 */
export async function stopStrays(
  deps: StopDeps & {
    exec: Exec
    platform: Platform
    out: (line: string) => void
  },
  config: Pick<StackConfig, "processes">,
  versions: string,
  paths: readonly string[]
): Promise<void> {
  const stop = async (
    name: ProcessSpec["name"],
    holders: readonly number[],
    marker: string
  ) => {
    for (const pid of holders) {
      const group = await groupOf(deps.exec, pid)
      if (group === undefined) continue
      // Of a group whose leader is gone, the process itself says whose it is.
      const args = (await deps.argsOf(group)) ?? (await deps.argsOf(pid)) ?? ""
      if (!args.includes(marker)) continue
      const outcome = await stopRecord(
        { name, pid: group, marker, mode: "prod" },
        deps
      )
      deps.out(
        `a part of eido ran without a pid file: ${outcome} (pid ${group})`
      )
    }
  }
  const pids = (listeners: readonly Listener[]) =>
    listeners.map(({ pid }) => pid)
  await stop("gate", await startedFrom(deps.exec, versions), STARTER)
  for (const { name, port } of config.processes)
    await stop(
      name,
      pids(await listenersOn(deps.exec, port, deps.platform)),
      STARTER
    )
  const marker = config.processes.find(({ name }) => name === "gate")?.marker
  if (marker !== undefined)
    await stop("gate", pids(await openedBy(deps.exec, paths)), marker)
}
