// Runs a command that may take minutes: with its own environment, in a process group of its own,
// and ended with everything it started when it takes too long, is asked to stop or never ends.
import { spawn } from "node:child_process"

import { awakeClock } from "./awake.ts"
import type { Run } from "./source.ts"

const DEFAULT_BYTES = 16 * 1024 * 1024
const TICK_MS = 1_000
const GRACE_MS = 5_000

/** `echo` gets the output as it comes, for the update's log. */
export const createCommand =
  (echo?: (text: string) => void): Run =>
  (command, args, options) =>
    new Promise((resolve) => {
      const cap = options.maxBytes ?? DEFAULT_BYTES
      const child = spawn(command, [...args], {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: { ...options.env },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      })
      const text = { stdout: "", stderr: "" }
      let size = 0
      let ended: string | undefined
      const signalAll = (signal: NodeJS.Signals) => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, signal)
        } catch {
          // Nothing of it is left.
        }
      }
      const stop = (why: string) => {
        if (ended !== undefined) return
        ended = why
        signalAll("SIGTERM")
        setTimeout(() => signalAll("SIGKILL"), GRACE_MS).unref()
      }
      const clock = awakeClock({
        now: Date.now,
        sleep: () => Promise.resolve(),
      })
      const started = clock.now()
      const timer = setInterval(
        () => {
          if (clock.now() - started >= options.timeoutMs)
            stop("it took too long")
        },
        Math.min(TICK_MS, options.timeoutMs)
      )
      const aborted = () => stop("it was stopped")
      if (options.signal?.aborted === true) aborted()
      options.signal?.addEventListener("abort", aborted)
      for (const name of ["stdout", "stderr"] as const) {
        child[name].setEncoding("utf8")
        child[name].on("data", (chunk: string) => {
          size += Buffer.byteLength(chunk)
          if (size > cap) stop("it printed too much")
          else text[name] += chunk
          echo?.(chunk)
        })
      }
      let settled = false
      const finish = (code: number, problem?: string) => {
        if (settled) return
        settled = true
        clearInterval(timer)
        options.signal?.removeEventListener("abort", aborted)
        // What it left running must not outlive it: the directory it works in may be removed next.
        signalAll("SIGKILL")
        const why = ended ?? problem
        resolve({
          code: why === undefined ? code : code === 0 ? 1 : code,
          stdout: text.stdout,
          stderr:
            why === undefined
              ? text.stderr
              : `${text.stderr}${command}: ${why}\n`,
        })
      }
      child.once("error", (error) => finish(127, error.message))
      child.once("close", (code) => finish(code ?? 1))
      // A process it left behind can hold the pipes open for ever.
      child.once("exit", (code) =>
        setTimeout(() => finish(code ?? 1), TICK_MS).unref()
      )
    })
