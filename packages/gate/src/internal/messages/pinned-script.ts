import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { WriteRefusedError } from "../executor"
import {
  SessionBridgeOutcomeUnknownError,
  SessionUnavailableError,
} from "../session-bridge/client"

// The gate's own run of a pinned Messages script on the login stack (ADR 0017, "Amendment: the
// login stack"). The script is read, checked against its hash and handed to `osascript` on its
// standard input, so what runs is what was checked. Values are arguments after `-`, which
// `osascript` never reads as options and never splices into the source.

/** One script file in `scripts/`, pinned to its bytes. */
export type PinnedScript = { path: string; sha256: string }

export const messagesScriptPath = (name: string): string =>
  join(dirname(fileURLToPath(import.meta.url)), "scripts", name)

export type ScriptRunOptions = {
  command?: string
  scriptPath?: string
  timeoutMs?: number
}

/**
 * Longer than the bridge's 10 s: the first Apple event makes macOS ask the owner whether the gate
 * may control Messages, and killing the script while that prompt is up would record a send that
 * never happened as an unknown outcome.
 */
export const MESSAGES_SCRIPT_MS = 60_000
/** The scripts answer a few bytes; more is a script that did something else. */
const OUTPUT_LIMIT_BYTES = 4 * 1024

function pinnedSource({ path, sha256 }: PinnedScript): Buffer {
  let source: Buffer
  try {
    source = readFileSync(path)
  } catch {
    throw new WriteRefusedError("unknown_script")
  }
  if (createHash("sha256").update(source).digest("hex") !== sha256)
    throw new WriteRefusedError("unknown_script")
  return source
}

const unknown = (message: string) =>
  new SessionBridgeOutcomeUnknownError(message)

/**
 * Runs a pinned script once and returns what it printed. A script that never started did nothing.
 * One that started and did not exit cleanly may have done its work, so it is an unknown outcome,
 * except a refused Automation permission, which macOS raises before the first Apple event.
 */
export async function runPinnedScript(
  script: PinnedScript,
  args: readonly string[],
  options: ScriptRunOptions = {}
): Promise<string> {
  const source = pinnedSource({
    ...script,
    path: options.scriptPath ?? script.path,
  })
  // An argument cannot hold a NUL, so such a value could only arrive cut short.
  if (args.some((value) => value.includes("\0")))
    throw new WriteRefusedError("invalid_request")
  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      options.command ?? "/usr/bin/osascript",
      ["-", ...args],
      { stdio: ["pipe", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin" } }
    )
    let started = false
    let stdout = ""
    let stderr = ""
    let outputBytes = 0
    const stop = (message: string) => {
      clearTimeout(timer)
      child.kill("SIGKILL")
      reject(unknown(message))
    }
    const timer = setTimeout(() => {
      stop("the Messages script did not finish in time")
    }, options.timeoutMs ?? MESSAGES_SCRIPT_MS)
    child.once("spawn", () => {
      started = true
    })
    child.on("error", () => {
      clearTimeout(timer)
      reject(
        started
          ? unknown("the Messages script failed after it started")
          : new SessionUnavailableError("osascript could not be started")
      )
    })
    child.stdout.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length
      if (outputBytes > OUTPUT_LIMIT_BYTES)
        stop("the Messages script was stopped at the output limit")
      else stdout += chunk.toString("utf8")
    })
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-OUTPUT_LIMIT_BYTES)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(stdout)
      else if (
        stderr.includes("-1743") ||
        stderr.includes("Not authorized to send Apple events")
      )
        reject(new WriteRefusedError("automation_denied"))
      else reject(unknown("the Messages script failed after it started"))
    })
    // A child that exits without reading leaves EPIPE here; its exit code already tells.
    child.stdin.on("error", () => undefined)
    child.stdin.end(source)
  })
}
