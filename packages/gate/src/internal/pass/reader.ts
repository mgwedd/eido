import { spawn } from "node:child_process"
import { mkdir, rm } from "node:fs/promises"
import type {
  GatePassItems,
  GatePassSettings,
  PassKeyReference,
  PassManager,
} from "@eido/schemas"
import { validateGatePassItems } from "@eido/schemas"
import type { Vault, VaultKey } from "../vault/vault"

// What the gate's three password manager readers share (ADR 0021). Each runs its maker's own
// command, a private copy of the bytes the owner pinned, with no shell, an environment of the
// gate's making and a home directory only the gate can write. A value comes out on stdout and is
// returned to the caller in this process. Nothing a command prints is ever logged, stored or put
// in an error: a failure is one word.

/** The owner's access token for `manager`: read-only, and limited to what they granted it. */
export const passTokenKey = (manager: PassManager): VaultKey => ({
  // Proton Pass keeps the name it was stored under before there was a choice.
  connector: manager === "proton_pass" ? "proton-pass" : manager,
  kind: "api_key",
  client: "read",
})

/** The manager the signed settings name. A row from before there was a choice means Proton Pass. */
export const managerOf = (settings: GatePassSettings): PassManager =>
  settings.manager ?? "proton_pass"

export type PassFailure =
  "no_token" | "sign_in_failed" | "not_readable" | "cli_unavailable" | "timeout"

export class PassError extends Error {
  readonly code: PassFailure

  constructor(code: PassFailure) {
    super(`the password manager could not be read: ${code}`)
    this.name = "PassError"
    this.code = code
  }
}

export type PassReader = {
  /** One field's value. `reason` goes in the manager's own access log, where it keeps one. */
  read: (
    reference: Pick<PassKeyReference, "shareId" | "itemId" | "field">,
    reason: string
  ) => Promise<string>
  /** The active items the token can see, by title. No value is returned. */
  items: () => Promise<GatePassItems>
  /**
   * Drops the stored session, so the next call signs in with the token of the moment. It runs no
   * command, so it works while the command is not set up or refused.
   */
  forget: () => Promise<void>
}

/** One reader per manager. One whose command cannot run answers `cli_unavailable`. */
export type PassReaders = Readonly<Record<PassManager, PassReader>>

export type ReaderOptions = {
  /** The path of the private copy while it still has the pinned bytes (`installFileHelperCopy`). */
  binary: () => Promise<string | undefined>
  vault: Vault
  /** A directory of the gate's own; created `0700`. */
  sessionDir: string
  timeoutMs?: number
}

const TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const MAX_ITEMS = 500

export type Ran = { code: number | null; stdout: string }

/** Runs the binary with no shell; stderr is drained and dropped. */
function run(
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
    })
    const chunks: Buffer[] = []
    let size = 0
    let failure: PassFailure | undefined
    const stop = (code: PassFailure) => {
      failure ??= code
      child.kill("SIGKILL")
    }
    const timer = setTimeout(() => stop("timeout"), timeoutMs)
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_OUTPUT_BYTES) stop("not_readable")
      else chunks.push(chunk)
    })
    child.on("error", () => {
      clearTimeout(timer)
      reject(new PassError("cli_unavailable"))
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (failure !== undefined) reject(new PassError(failure))
      else resolve({ code, stdout: Buffer.concat(chunks).toString("utf8") })
    })
  })
}

/** Runs the pinned command in its session directory; `env` is everything it is told. */
export function commandRunner(options: ReaderOptions) {
  const { sessionDir } = options
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  // One call at a time: a command's session files are not made for two writers.
  let last: Promise<unknown> = Promise.resolve()
  const queued = <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work, work)
    last = next.catch(() => undefined)
    return next
  }
  return {
    queued,
    invoke: async (
      args: readonly string[],
      env: Record<string, string>
    ): Promise<Ran> => {
      const binary = await options.binary()
      if (binary === undefined) throw new PassError("cli_unavailable")
      await mkdir(sessionDir, { recursive: true, mode: 0o700 })
      return run(
        binary,
        args,
        { HOME: sessionDir, ...env },
        sessionDir,
        timeoutMs
      )
    },
    forget: () =>
      queued(() => rm(sessionDir, { recursive: true, force: true })),
  }
}

export type JsonRecord = Record<string, unknown>

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** A JSON reply; text that is not JSON is `not_readable`. */
export function json(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new PassError("not_readable")
  }
}

/** The records of a JSON list; anything else is `not_readable`. */
export function records(list: unknown): JsonRecord[] {
  if (!Array.isArray(list)) throw new PassError("not_readable")
  return list.filter(isRecord)
}

const titled = (value: unknown): string => {
  const text = typeof value === "string" ? value.trim().slice(0, 200) : ""
  return text === "" ? "(no name)" : text
}

/** What a manager said of one item, before any of it is checked. */
export type FoundItem = {
  shareId: unknown
  itemId: unknown
  vault: unknown
  title: unknown
  /** Where an item of this kind keeps a key. */
  field: string
}

/** The picker's list. An item with no ids is left out. */
export function itemList(found: readonly FoundItem[]): GatePassItems {
  const items: GatePassItems["items"] = []
  for (const { shareId, itemId, vault, title, field } of found) {
    if (items.length >= MAX_ITEMS) break
    if (typeof shareId !== "string" || typeof itemId !== "string") continue
    items.push({
      shareId,
      itemId,
      vault: titled(vault),
      title: titled(title),
      field,
    })
  }
  const checked = validateGatePassItems({ items })
  if (!checked.ok) throw new PassError("not_readable")
  return checked.value
}

/** One line of output: the value alone, or `not_readable` when there is none. */
export function oneValue(value: unknown): string {
  const text = typeof value === "string" ? value.replace(/\r?\n$/, "") : ""
  if (text === "") throw new PassError("not_readable")
  return text
}
