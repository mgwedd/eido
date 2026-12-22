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
import type { MessagesReaderConfig } from "./config"
import type { MessagesScriptSender } from "./send"

// The send on the login stack (ADR 0017, "Amendment: the login stack"): there is no session
// bridge, because the gate itself runs as the owner, so the gate runs the pinned send script, as
// `thingsRunner` runs the Things scripts. The script is the same bytes the bridge pins: it is
// read, checked against that hash and handed to `osascript` on its standard input, so what runs
// is what was checked. The recipient, service and text are arguments after `-`, which `osascript`
// never reads as options and never splices into the source.

export const MESSAGES_SEND_SCRIPT_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "scripts",
  "messages-send.applescript"
)
/** The same pin as `MessagesSendScript.sha256` in apps/helper. */
export const MESSAGES_SEND_SCRIPT_SHA256 =
  "387526c39caa6f37f470968027c025d3cfa75da7d2ee5f6c797d18bb9d174643"

/**
 * Longer than the bridge's 10 s: the first send makes macOS ask the owner whether the gate may
 * control Messages, and killing the script while that prompt is up would record a send that never
 * happened as an unknown outcome.
 */
export const MESSAGES_DIRECT_SEND_MS = 60_000
/** The script answers one word; more is a script that did something else. */
const OUTPUT_LIMIT_BYTES = 4 * 1024

export type DirectSendOptions = {
  command?: string
  scriptPath?: string
  timeoutMs?: number
}

function pinnedScript(path: string): Buffer {
  let source: Buffer
  try {
    source = readFileSync(path)
  } catch {
    throw new WriteRefusedError("unknown_script")
  }
  if (
    createHash("sha256").update(source).digest("hex") !==
    MESSAGES_SEND_SCRIPT_SHA256
  )
    throw new WriteRefusedError("unknown_script")
  return source
}

const unknown = (message: string) =>
  new SessionBridgeOutcomeUnknownError(message)

/**
 * Runs the pinned script once. A script that never started sent nothing. One that started and
 * did not exit cleanly may have sent, so it is an unknown outcome, except a refused Automation
 * permission, which macOS raises before the first Apple event.
 */
export function directMessagesSender(
  options: DirectSendOptions = {}
): MessagesScriptSender {
  const command = options.command ?? "/usr/bin/osascript"
  const scriptPath = options.scriptPath ?? MESSAGES_SEND_SCRIPT_PATH
  const timeoutMs = options.timeoutMs ?? MESSAGES_DIRECT_SEND_MS

  return async ({ to, service, text }) => {
    const source = pinnedScript(scriptPath)
    // An argument cannot hold a NUL, so such a text could only arrive cut short.
    if ([to, service, text].some((value) => value.includes("\0")))
      throw new WriteRefusedError("invalid_request")
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, ["-", to, service, text], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { PATH: "/usr/bin:/bin" },
      })
      let started = false
      let stderr = ""
      let outputBytes = 0
      const stop = (message: string) => {
        clearTimeout(timer)
        child.kill("SIGKILL")
        reject(unknown(message))
      }
      const timer = setTimeout(() => {
        stop("the Messages script did not finish in time")
      }, timeoutMs)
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
      })
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-OUTPUT_LIMIT_BYTES)
      })
      child.on("close", (code) => {
        clearTimeout(timer)
        if (code === 0) resolve()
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
}

/**
 * The direct sender, only where the gate is the owner: the reader's owner uid is the gate's own
 * and no session bridge is configured. Under the plane split the gate has another uid and no
 * login session, so it sends through the bridge or not at all.
 */
export function directSenderFor(
  config: { sessionBridge?: unknown; messagesReader?: MessagesReaderConfig },
  uid: number | undefined = process.getuid?.()
): MessagesScriptSender | undefined {
  return config.sessionBridge === undefined &&
    config.messagesReader !== undefined &&
    config.messagesReader.ownerUid === uid
    ? directMessagesSender()
    : undefined
}
