import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import type {
  GateThingsAreaList,
  GateThingsProjectItem,
  GateThingsProjectList,
  GateThingsTagList,
  GateThingsTodoItem,
  GateThingsTodoList,
} from "@eido/schemas"
import {
  SessionBridgeOutcomeUnknownError,
  SessionBridgeRefusal,
  SessionUnavailableError,
  bridgeResponseLimit,
  bridgeStdout,
  bridgeTimeout,
} from "../session-bridge/client"
import type { SessionBridge } from "../session-bridge/client"

const here = dirname(fileURLToPath(import.meta.url))
export const SCRIPTS_DIR = join(here, "scripts")

export const RECORD_SEPARATOR = "\u001E"
export const FIELD_SEPARATOR = "\u001F"
export const MAX_OUTPUT_BYTES = 5 * 1024 * 1024 // 5 MiB
export const SCRIPT_TIMEOUT_MS = 10_000 // 10 seconds
/** The longest a stopped read is waited for to be gone, before its failure is reported anyway. */
export const STOP_WAIT_MS = 1_000

export type ThingsErrorCode =
  "things_unavailable" | "automation_denied" | "session_unavailable"

/**
 * Why Things is `things_unavailable`, when that is known. `timeout`: the script ran into its limit.
 * `not_open`: macOS had no running Things to ask. `busy`: other reads were still going, so this one
 * never started and says nothing about Things.
 */
export type ThingsFailure = "timeout" | "not_open" | "busy"

export class ThingsError extends Error {
  readonly code: ThingsErrorCode
  readonly reason: ThingsFailure | undefined

  constructor(
    code: ThingsErrorCode,
    message: string,
    options?: ErrorOptions & { reason?: ThingsFailure | undefined }
  ) {
    super(message, options)
    this.name = "ThingsError"
    this.code = code
    this.reason = options?.reason
  }
}

/**
 * What osascript's error says about a script that failed. It ends with the error's number, which
 * no language setting changes. -1743 is a refused Automation permission; -600 "Application isn't
 * running" and -609 "Connection is invalid" are a Things that could not be started or quit while
 * it was asked; -1712 is an Apple event Things did not answer.
 */
function failedScript(code: number | null, stderr: string): ThingsError {
  if (
    stderr.includes("-1743") ||
    stderr.includes("Not authorized to send Apple events")
  )
    return new ThingsError(
      "automation_denied",
      "macOS Automation permission denied for Things"
    )
  const number = /\((-\d+)\)\s*$/.exec(stderr)?.[1]
  const reason =
    number === "-600" || number === "-609"
      ? "not_open"
      : number === "-1712"
        ? "timeout"
        : undefined
  return new ThingsError(
    "things_unavailable",
    `Things error (exit code ${code}): ${stderr.trim()}`,
    { reason }
  )
}

/**
 * The scripts that change Things, by name without the suffix: the ones `things-writers.ts` runs.
 * A write killed at the output limit may already have changed Things, so its overflow is an
 * unknown outcome (#1033); a read's overflow proves nothing about Things and stays a clean failure.
 */
export const THINGS_WRITE_SCRIPTS: ReadonlySet<string> = new Set([
  "add-todo",
  "update-todo",
  "schedule-todo",
  "complete-todo",
  "cancel-todo",
  "add-project",
  "restore-item",
])

/**
 * The error for a script whose output went past `MAX_OUTPUT_BYTES`. The child was killed (or its
 * reply was refused) after it started, so a write script may have run in part or in full.
 */
function overflowError(scriptName: string): ThingsError {
  const message = "osascript output exceeded limit"
  return THINGS_WRITE_SCRIPTS.has(scriptName)
    ? new ThingsError("things_unavailable", message, {
        cause: new SessionBridgeOutcomeUnknownError(
          "the Things script was stopped at the output limit after it started"
        ),
      })
    : new ThingsError("things_unavailable", message)
}

/**
 * The key of the write being run (#911). Through the session bridge a write script carries it,
 * and a second request with the same key is answered from the bridge's journal instead of
 * running again. A read script, and the direct osascript runner, ignore it. `timeoutMs` replaces
 * `SCRIPT_TIMEOUT_MS` in the direct runner only: the bridge holds every script to its own 10 s.
 */
export type ThingsCallOptions = { idempotencyKey?: string; timeoutMs?: number }
export type ThingsScriptRunner = (
  scriptName: string,
  argv?: readonly string[],
  options?: ThingsCallOptions
) => Promise<string>

/**
 * Executes a fixed AppleScript by file name from `SCRIPTS_DIR` with `argv` passed to `on run argv`.
 * Values are NEVER interpolated into script source.
 *
 * A read stopped at a limit fails once its process is gone (or after `STOP_WAIT_MS`), so whoever
 * waits for its turn does not ask Things while it may still be asking.
 */
export async function runThingsScript(
  scriptName: string,
  argv: readonly string[] = [],
  { timeoutMs = SCRIPT_TIMEOUT_MS }: ThingsCallOptions = {}
): Promise<string> {
  const scriptPath = join(SCRIPTS_DIR, `${scriptName}.applescript`)
  return new Promise((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    let killed = false

    const child = spawn("/usr/bin/osascript", [scriptPath, ...argv], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin" },
    })

    const stop = (error: ThingsError) => {
      killed = true
      clearTimeout(timer)
      child.kill("SIGKILL")
      if (THINGS_WRITE_SCRIPTS.has(scriptName)) return reject(error)
      const giveUp = setTimeout(() => reject(error), STOP_WAIT_MS)
      child.once("close", () => {
        clearTimeout(giveUp)
        reject(error)
      })
    }

    const timer = setTimeout(() => {
      // A script killed at its limit may already have changed Things (#926), so a write whose
      // script timed out is an unknown outcome, never a clean failure.
      stop(
        new ThingsError("things_unavailable", "osascript execution timed out", {
          reason: "timeout",
          cause: new SessionBridgeOutcomeUnknownError(
            "osascript timed out after it was started"
          ),
        })
      )
    }, timeoutMs)

    child.stdout.on("data", (chunk: Buffer) => {
      if (killed) return
      stdout += chunk.toString("utf8")
      if (Buffer.byteLength(stdout, "utf8") > MAX_OUTPUT_BYTES)
        stop(overflowError(scriptName))
    })

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })

    child.on("error", (err) => {
      clearTimeout(timer)
      if (killed) return
      reject(new ThingsError("things_unavailable", err.message))
    })

    child.on("close", (code) => {
      clearTimeout(timer)
      if (killed) return
      if (code === 0) resolve(stdout)
      else reject(failedScript(code, stderr))
    })
  })
}

/** The bridge's 10 s osascript limit plus its receive and reply limits (worst case 30 s), with margin. */
export const BRIDGE_SCRIPT_TIMEOUT_MS = bridgeTimeout(SCRIPT_TIMEOUT_MS)

const SCRIPT_SUFFIX = ".applescript"

/**
 * The SHA-256 of every script in `SCRIPTS_DIR`, by name without the suffix. Read once, so a call
 * hashes nothing and a name outside the table never reaches the file system.
 */
function scriptDigests(): ReadonlyMap<string, string> {
  const digests = new Map<string, string>()
  for (const file of readdirSync(SCRIPTS_DIR)) {
    if (!file.endsWith(SCRIPT_SUFFIX)) continue
    digests.set(
      file.slice(0, -SCRIPT_SUFFIX.length),
      createHash("sha256")
        .update(readFileSync(join(SCRIPTS_DIR, file)))
        .digest("hex")
    )
  }
  return digests
}

/**
 * Runs the same script in the owner's session through the session bridge (#826). The gate
 * sends the SHA-256 of its own copy, taken once when the runner is made, so the bridge refuses a
 * script that differs from the one it checked at start. A name outside the fixed script table is
 * refused before anything is sent. The stdout limit and decoding match `runThingsScript`.
 */
export function bridgeThingsRunner(bridge: SessionBridge): ThingsScriptRunner {
  const digests = scriptDigests()
  return async (scriptName, argv = [], call = {}) => {
    const sha256 = digests.get(scriptName)
    if (sha256 === undefined)
      throw new ThingsError("things_unavailable", "Unknown Things script")
    let stdout: Buffer
    try {
      stdout = await bridgeStdout(
        bridge,
        {
          op: "things",
          script: scriptName,
          sha256,
          argv: [...argv],
          ...(call.idempotencyKey !== undefined &&
          THINGS_WRITE_SCRIPTS.has(scriptName)
            ? { idempotencyKey: call.idempotencyKey }
            : {}),
        },
        {
          timeoutMs: BRIDGE_SCRIPT_TIMEOUT_MS,
          maxResponseBytes: bridgeResponseLimit(MAX_OUTPUT_BYTES),
        }
      )
    } catch (error) {
      if (error instanceof SessionUnavailableError)
        throw new ThingsError(
          "session_unavailable",
          "The owner's session is unavailable",
          { cause: error }
        )
      if (
        error instanceof SessionBridgeRefusal &&
        error.code === "automation_denied"
      )
        throw new ThingsError(
          "automation_denied",
          "macOS Automation permission denied for Things"
        )
      // The bridge killed the script at its time or output limit (#926, #1033): the script may
      // have run, so `timeout` is never a clean failure. A write that overflows is the same.
      if (error instanceof SessionBridgeRefusal && error.code === "timeout")
        throw new ThingsError(
          "things_unavailable",
          "Things was stopped at a limit through the session bridge",
          {
            reason: "timeout",
            cause: new SessionBridgeOutcomeUnknownError(
              "the session bridge stopped the Things script at a limit"
            ),
          }
        )
      throw new ThingsError(
        "things_unavailable",
        "Things is unavailable through the session bridge",
        { cause: error }
      )
    }
    if (stdout.length > MAX_OUTPUT_BYTES) throw overflowError(scriptName)
    return stdout.toString("utf8")
  }
}

/** The bridge runner when the gate has a session bridge, else the direct osascript runner. */
export function thingsRunner(bridge?: SessionBridge): ThingsScriptRunner {
  return bridge === undefined ? runThingsScript : bridgeThingsRunner(bridge)
}

function parseStatus(s: string): "open" | "completed" | "canceled" {
  const lower = s.toLowerCase()
  if (lower.includes("complet")) return "completed"
  if (lower.includes("cancel")) return "canceled"
  return "open"
}

export function parseTodoRow(raw: string): GateThingsTodoItem {
  const cells = raw.split(FIELD_SEPARATOR)
  const [
    id,
    name,
    status,
    notes,
    tagsRaw,
    area,
    project,
    dueDate,
    activationDate,
    modificationDate,
    creationDate,
  ] = cells
  return {
    id: (id ?? "").trim(),
    name: name ?? "",
    status: parseStatus(status ?? ""),
    notes: notes ?? "",
    tags: (tagsRaw ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t.length > 0),
    area: area && area.length > 0 ? area : null,
    project: project && project.length > 0 ? project : null,
    dueDate: dueDate && dueDate.length > 0 ? dueDate : null,
    activationDate:
      activationDate && activationDate.length > 0 ? activationDate : null,
    modificationDate:
      modificationDate && modificationDate.length > 0 ? modificationDate : null,
    creationDate: creationDate && creationDate.length > 0 ? creationDate : null,
  }
}

/** The cells of each row, in the order the scripts write them. */
const TODO_CELLS = 11
const PROJECT_CELLS = 10
const AREA_CELLS = 2
const TAG_CELLS = 1
/** An id of Things: letters and digits, and in its older databases hyphens. */
const ROW_ID = /^[A-Za-z0-9-]+$/

/**
 * The rows of a list that are whole. A name or notes that hold a separator make more cells or more
 * rows, and a row they made would give words of the owner's as if they were an id or a title.
 */
const wholeRows = (raw: string, cells: number): string[] =>
  raw
    .trim()
    .split(RECORD_SEPARATOR)
    .filter((row) => row.split(FIELD_SEPARATOR).length === cells)

/** The items of a list whose rows are whole and start with an id. */
const itemsIn = <T extends { id: string }>(
  raw: string,
  cells: number,
  parse: (row: string) => T
): T[] =>
  wholeRows(raw, cells)
    .map(parse)
    .filter(({ id }) => ROW_ID.test(id))

const isWholeRow = (raw: string, cells: number): boolean =>
  !raw.includes(RECORD_SEPARATOR) && raw.split(FIELD_SEPARATOR).length === cells

/**
 * Whether the answer about one to-do is one whole row. The scripts pass a title or notes on as they
 * are, so text that holds a separator makes more cells or more rows, and then no cell can be trusted
 * to be the one it stands for.
 */
export const isWholeTodoRow = (raw: string): boolean =>
  isWholeRow(raw, TODO_CELLS)
/** The same of a project. */
export const isWholeProjectRow = (raw: string): boolean =>
  isWholeRow(raw, PROJECT_CELLS)

export function parseTodoList(raw: string): GateThingsTodoList {
  return { items: itemsIn(raw, TODO_CELLS, parseTodoRow) }
}

export function parseProjectRow(raw: string): GateThingsProjectItem {
  const cells = raw.split(FIELD_SEPARATOR)
  const [
    id,
    name,
    area,
    status,
    headingsRaw,
    count,
    notes,
    dueDate,
    activationDate,
    tagsRaw,
  ] = cells
  return {
    id: (id ?? "").trim(),
    name: name ?? "",
    area: area && area.length > 0 ? area : null,
    status: parseStatus(status ?? ""),
    headings: (headingsRaw ?? "")
      .split("|")
      .map((h) => h.trim())
      .filter((h) => h.length > 0),
    todoCount: Math.max(0, parseInt(count ?? "0", 10) || 0),
    notes: notes ?? "",
    dueDate: dueDate && dueDate.length > 0 ? dueDate : null,
    activationDate:
      activationDate && activationDate.length > 0 ? activationDate : null,
    tags: (tagsRaw ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t.length > 0),
  }
}

export function parseProjectList(raw: string): GateThingsProjectList {
  return { projects: itemsIn(raw, PROJECT_CELLS, parseProjectRow) }
}

export function parseAreaList(raw: string): GateThingsAreaList {
  return {
    areas: itemsIn(raw, AREA_CELLS, (row) => {
      const [id, name] = row.split(FIELD_SEPARATOR)
      return { id: (id ?? "").trim(), name: name ?? "" }
    }),
  }
}

export function parseTagList(raw: string): GateThingsTagList {
  return {
    tags: wholeRows(raw, TAG_CELLS)
      .map((r) => r.trim())
      .filter((r) => r.length > 0),
  }
}
