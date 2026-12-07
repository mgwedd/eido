import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, isAbsolute } from "node:path"
import {
  validateGateAppleRequest,
  validateGateAppleResponse,
  validateGateSessionBridgeResponse,
} from "@eido/schemas"
import type { GateAppleRequest, GateAppleResponse } from "@eido/schemas"
import {
  SessionBridgeOutcomeUnknownError,
  SessionUnavailableError,
  bridgeTimeout,
} from "../session-bridge/client"
import type { SessionBridge } from "../session-bridge/client"

export const APPLE_MAX_BYTES = 1024 * 1024
export const APPLE_TIMEOUT_MS = 30_000
/**
 * The bridge runs EventKit in process and stops waiting for a call at 30 s (#911), the same
 * limit as the native runner. With the bridge's receive and reply limits the worst case is 50 s.
 */
export const APPLE_BRIDGE_TIMEOUT_MS = bridgeTimeout(APPLE_TIMEOUT_MS)
/** Helper processes one runner keeps alive at once; a call beyond it is refused, not queued. */
export const APPLE_MAX_CONCURRENT = 4
/** The installed Helper binary and the SHA-256 it must have, like the file helper (ADR 0006). */
export type AppleHelperConfig = { path: string; sha256: string }
export type AppleErrorCode =
  Extract<GateAppleResponse, { ok: false }>["code"] | "session_unavailable"
export class AppleError extends Error {
  readonly code: AppleErrorCode
  constructor(code: AppleErrorCode, options?: ErrorOptions) {
    super(`Apple Helper refused: ${code}`, options)
    this.name = "AppleError"
    this.code = code
  }
}
/**
 * The key of the write being sent (#911). Through the session bridge a write carries it, and a
 * second request with the same key is answered from the bridge's journal instead of running
 * again. A read, and the direct Helper child, ignore it.
 */
export type AppleCallOptions = { idempotencyKey?: string }
export type AppleRunner = (
  request: GateAppleRequest,
  options?: AppleCallOptions
) => Promise<unknown>

/** The operations that change Calendar or Reminders; only these carry a key to the bridge. */
const APPLE_WRITE_OPERATIONS: ReadonlySet<GateAppleRequest["operation"]> =
  new Set([
    "create_event",
    "update_event",
    "create_reminder",
    "complete_reminder",
  ])

function trustedParents(
  path: string,
  uid: number,
  followAliases: boolean
): void {
  let parent = dirname(path)
  for (;;) {
    const entry = lstatSync(parent)
    // Sticky directories protect an alias only from other owners. An alias owned
    // by an untrusted principal can still redirect a trusted configured path.
    if (entry.isSymbolicLink() && entry.uid !== uid && entry.uid !== 0) {
      throw new AppleError("unavailable")
    }
    const directory = followAliases ? statSync(parent) : entry
    if (
      !directory.isDirectory() ||
      (directory.uid !== uid && directory.uid !== 0) ||
      // A gate/root-owned sticky directory (for example /private/tmp) protects its
      // gate/root-owned children from replacement by another OS principal.
      ((directory.mode & 0o022) !== 0 && (directory.mode & 0o1000) === 0)
    ) {
      throw new AppleError("unavailable")
    }
    const ancestor = dirname(parent)
    if (ancestor === parent) break
    parent = ancestor
  }
}

/** Kills the Helper's process group, so nothing it started outlives it, then the Helper. */
function killGroup(child: ChildProcess): void {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch {
      // The group is already gone.
    }
  }
  child.kill("SIGKILL")
}

/** The bridge's own codes that mean the gate's framing or op name was wrong, not the request. */
const PROTOCOL_FAULT_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "unknown_op",
  "frame_too_large",
])

/** The longest status answer the gate reads: `{"ok":true,"result":{"buildSha256":"<64 hex>"}}` is 85 bytes. */
const STATUS_MAX_BYTES = 1024

/**
 * Asks the bridge which build it is and refuses unless that is the pinned Helper (#964). The
 * on-disk check above proves the file at the configured path; this proves the process that will
 * run EventKit was started from the same bytes, because the bridge hashes its own executable
 * when it starts. Nothing of the EventKit request has been sent by now, so a failure here is
 * never an unknown outcome: it carries no `cause` that says so, and it is not retried. An old
 * bridge answers `unknown_op`, which is refused like any other answer that is not the pin.
 * The hash is read once per call, so a bridge restarted on another build is caught on the next
 * request. It does not stop a same-uid process that serves the socket and lies about its hash;
 * that is the socket's file-system trust check (#892).
 */
async function checkBridgeBuild(
  bridge: SessionBridge,
  pin: string,
  timeoutMs: number
): Promise<void> {
  let answer: unknown
  try {
    answer = await bridge.call(
      { op: "status" },
      {
        timeoutMs: Math.min(timeoutMs, bridgeTimeout(0)),
        maxResponseBytes: STATUS_MAX_BYTES,
      }
    )
  } catch (error) {
    throw new AppleError(
      error instanceof SessionUnavailableError
        ? "session_unavailable"
        : "unavailable",
      error instanceof SessionUnavailableError ? { cause: error } : undefined
    )
  }
  const checked = validateGateSessionBridgeResponse(answer)
  if (
    !checked.ok ||
    !checked.value.ok ||
    !("buildSha256" in checked.value.result) ||
    checked.value.result.buildSha256 !== pin
  )
    throw new AppleError("unavailable")
}

/**
 * Sends the checked request to the bridge's in-process EventKit service (#826). Its answer is
 * the request-mode response, so it gets the Helper's own size limit and schema.
 */
async function viaBridge(
  bridge: SessionBridge,
  request: GateAppleRequest,
  timeoutMs: number,
  idempotencyKey: string | undefined
): Promise<unknown> {
  let answer: unknown
  try {
    answer = await bridge.call(
      {
        op: "eventkit",
        request,
        ...(idempotencyKey !== undefined &&
        APPLE_WRITE_OPERATIONS.has(request.operation)
          ? { idempotencyKey }
          : {}),
      },
      { timeoutMs, maxResponseBytes: APPLE_MAX_BYTES }
    )
  } catch (error) {
    throw new AppleError(
      error instanceof SessionUnavailableError
        ? "session_unavailable"
        : "unavailable",
      { cause: error }
    )
  }
  // The bridge's own refusals of the request come first. The gate checked the request against the
  // same schema before sending, so `invalid_request`, `unknown_op` and `frame_too_large` here are
  // a protocol fault between gate and bridge, never a bad request from the caller; `invalid_request`
  // also validates as a Helper answer and must not surface as the caller's 400.
  const envelope = validateGateSessionBridgeResponse(answer)
  if (
    envelope.ok &&
    !envelope.value.ok &&
    PROTOCOL_FAULT_CODES.has(envelope.value.code)
  )
    throw new AppleError("unavailable")
  // The bridge stopped waiting for EventKit at its limit, or refused a repeat of a key whose
  // first attempt has no recorded outcome (#911): the write may have happened, so this is not a
  // clean failure.
  if (envelope.ok && !envelope.value.ok && envelope.value.code === "timeout")
    throw new AppleError("unavailable", {
      cause: new SessionBridgeOutcomeUnknownError(
        "the session bridge stopped the EventKit call at its limit"
      ),
    })
  const response = validateGateAppleResponse(answer)
  if (!response.ok) {
    // One of the bridge's other codes answers that the request was refused. Anything else outside
    // the schema proves neither outcome (#912).
    if (envelope.ok && !envelope.value.ok) throw new AppleError("unavailable")
    throw new AppleError("unavailable", {
      cause: new SessionBridgeOutcomeUnknownError(
        "session bridge answer refused"
      ),
    })
  }
  if (!response.value.ok) throw new AppleError(response.value.code)
  return response.value.result
}

/**
 * Without `bridge`, the only peer is the child inheriting these anonymous pipes; no listener is
 * opened. With it, the Helper runs in the owner's session instead, and the gate still checks the
 * Helper's pin and the concurrency limit first.
 */
export function createAppleRunner(
  helper: AppleHelperConfig | undefined,
  options: {
    platform?: NodeJS.Platform
    timeoutMs?: number
    bridge?: SessionBridge
  } = {}
): AppleRunner {
  let running = 0
  return async (request, call = {}) => {
    if (
      (options.platform ?? process.platform) !== "darwin" ||
      helper === undefined ||
      !isAbsolute(helper.path) ||
      !/^[0-9a-f]{64}$/.test(helper.sha256)
    ) {
      throw new AppleError("unavailable")
    }
    const { path } = helper
    const checked = validateGateAppleRequest(request)
    if (!checked.ok) throw new AppleError("invalid_request")
    const input = JSON.stringify(checked.value)
    if (Buffer.byteLength(input) > APPLE_MAX_BYTES)
      throw new AppleError("invalid_request")
    let executable: string
    try {
      const uid = process.getuid?.()
      if (uid === undefined || !lstatSync(path).isFile()) {
        throw new AppleError("unavailable")
      }
      // Resolve directory aliases once and launch only this canonical path. Checking the
      // final inode alone leaves an attacker-writable ancestor free to replace it before spawn.
      executable = realpathSync(path)
      const file = lstatSync(executable)
      if (
        !file.isFile() ||
        // The Helper is the gate user's own build or, under the plane split, the root-owned
        // copy in the installed app (#781). Root alone can write that copy, so it is as
        // trusted as the root-owned directories checked below. Any other owner is refused.
        (file.uid !== uid && file.uid !== 0) ||
        (file.mode & 0o022) !== 0 ||
        // A setuid or setgid Helper would run with its owner's identity, not the gate's.
        (file.mode & 0o6000) !== 0 ||
        (file.mode & 0o111) === 0
      ) {
        throw new AppleError("unavailable")
      }
      // Check the alias location too: an unsafe directory must not choose which
      // otherwise trusted binary this gate configuration resolves to.
      trustedParents(path, uid, true)
      trustedParents(executable, uid, false)
      // Hash the bytes that will run: a rebuilt or swapped binary is refused before spawn.
      const digest = createHash("sha256")
        .update(readFileSync(executable))
        .digest("hex")
      if (digest !== helper.sha256) throw new AppleError("unavailable")
    } catch {
      throw new AppleError("unavailable")
    }
    if (running >= APPLE_MAX_CONCURRENT) throw new AppleError("unavailable")
    if (options.bridge !== undefined) {
      running += 1
      try {
        await checkBridgeBuild(
          options.bridge,
          helper.sha256,
          options.timeoutMs ?? APPLE_BRIDGE_TIMEOUT_MS
        )
        return await viaBridge(
          options.bridge,
          checked.value,
          options.timeoutMs ?? APPLE_BRIDGE_TIMEOUT_MS,
          call.idempotencyKey
        )
      } finally {
        running -= 1
      }
    }
    return new Promise((resolve, reject) => {
      const child = (() => {
        try {
          // detached makes the Helper a process group leader, so a timeout kills its children too.
          return spawn(executable, [], {
            cwd: "/",
            detached: true,
            env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
            stdio: ["pipe", "pipe", "ignore"],
          })
        } catch {
          throw new AppleError("unavailable")
        }
      })()
      // Held until the process is gone, not just until the call settles.
      running += 1
      let released = false
      const release = () => {
        if (released) return
        released = true
        running -= 1
      }
      child.on("exit", release)
      let settled = false
      const chunks: Buffer[] = []
      let size = 0
      const finish = (error?: AppleError, result?: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error !== undefined) {
          killGroup(child)
          reject(error)
        } else resolve(result)
      }
      const timer = setTimeout(
        () => finish(new AppleError("unavailable")),
        options.timeoutMs ?? APPLE_TIMEOUT_MS
      )
      child.on("error", () => {
        if (child.pid === undefined) release()
        finish(new AppleError("unavailable"))
      })
      child.stdin.on("error", () => finish(new AppleError("unavailable")))
      child.stdout.on("error", () => finish(new AppleError("unavailable")))
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > APPLE_MAX_BYTES) finish(new AppleError("unavailable"))
        else chunks.push(chunk)
      })
      child.on("close", (code) => {
        release()
        if (settled) return
        if (code !== 0) return finish(new AppleError("unavailable"))
        try {
          const parsed: unknown = JSON.parse(
            Buffer.concat(chunks).toString("utf8")
          )
          const response = validateGateAppleResponse(parsed)
          if (!response.ok) return finish(new AppleError("unavailable"))
          if (!response.value.ok)
            return finish(new AppleError(response.value.code))
          finish(undefined, response.value.result)
        } catch {
          finish(new AppleError("unavailable"))
        }
      })
      child.stdin.end(input)
    })
  }
}
