// `node --import infra/ts-hooks.ts infra/stack/log-pipe.ts <component> <log file> <command> [args…]`
// (#1162): how `stack:prod --background` runs a service, so its file gets JSONL records only. It
// runs the command with piped output, writes each line through the stack log, and exits with the
// command's code. It leads the process group and the command stays in it, so the stack's stop
// reaches both; the pipe ignores the stop signal itself and keeps reading until the command exits,
// so the command's last lines still reach the file.
import { spawn } from "node:child_process"
import type { Readable } from "node:stream"

import { LOG_COMPONENTS, type LogComponent, type LogFile } from "@eido/schemas"

import { diskLogFile } from "./log-file.ts"
import { stackLog } from "./log-lines.ts"

export type PipeArgs = {
  component: LogComponent
  logFile: string
  command: string
  args: string[]
}

const isComponent = (value: string): value is LogComponent =>
  (LOG_COMPONENTS as readonly string[]).includes(value)

/** The pipe's arguments, or undefined when they are not `<component> <log file> <command> …`. */
export function parsePipeArgs(argv: readonly string[]): PipeArgs | undefined {
  const [component, logFile, command, ...args] = argv
  if (component === undefined || !isComponent(component)) return undefined
  if (logFile === undefined || logFile === "") return undefined
  if (command === undefined || command === "") return undefined
  return { component, logFile, command, args }
}

export type PipedChild = {
  stdout: Readable
  stderr: Readable
  /** The exit code, or null when a signal ended it. */
  exited: Promise<number | null>
}

/** Writes `child`'s output to `file` as records until it exits; resolves with its exit status. */
export async function pipeChild(
  component: LogComponent,
  child: PipedChild,
  file: LogFile,
  now: () => Date
): Promise<number> {
  const log = stackLog({ component, file, now })
  log.note("process.start", { service: component })
  const ended = (["stdout", "stderr"] as const).map(
    (name) =>
      new Promise<void>((resolve) => {
        const stream = child[name]
        const writer = log[name]
        stream.setEncoding("utf8")
        stream.on("data", (chunk: string) => writer.push(chunk))
        // `close` comes after `end`, and also when the stream is torn down without one.
        stream.once("close", () => {
          writer.flush()
          resolve()
        })
      })
  )
  const code = await child.exited
  await Promise.all(ended)
  log.note("process.exit", { service: component, exitCode: code })
  return code ?? 1
}

/** Runs the pipe for `argv`; resolves with the exit status for the process. */
export async function runLogPipe(argv: readonly string[]): Promise<number> {
  const parsed = parsePipeArgs(argv)
  if (parsed === undefined) {
    console.error(
      "usage: log-pipe.ts <gate|core|web|supervisor> <log file> <command> [args…]"
    )
    return 2
  }
  const child = spawn(parsed.command, parsed.args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code))
    child.once("error", () => resolve(127))
  })
  return await pipeChild(
    parsed.component,
    { stdout: child.stdout, stderr: child.stderr, exited },
    diskLogFile(parsed.logFile),
    () => new Date()
  )
}

if (import.meta.main) {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => {
      // The command got the same signal through the group; wait for it to exit.
    })
  process.exit(await runLogPipe(process.argv.slice(2)))
}
