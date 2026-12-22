import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdir, rm } from "node:fs/promises"
import type { GatePassItems, PassKeyReference } from "@eido/schemas"
import { validateGatePassItems } from "@eido/schemas"
import type { Vault, VaultKey } from "../vault/vault"

// The gate's only use of Proton's `pass-cli` (ADR 0021): list what the owner's access token can
// see, and read one field of one item by id. The gate runs a private copy of the binary the owner
// pinned, with an environment of its own making, in a session directory only it can write. The
// token goes in through the environment of the one login call. A field value comes out on stdout
// and is returned to the caller in this process. Nothing the CLI prints is ever logged, stored or
// put in an error: a failure is one word.

/** The owner's access token: agent-scoped, granted to the vaults the owner chose. */
export const PASS_TOKEN_KEY: VaultKey = {
  connector: "proton-pass",
  kind: "api_key",
  client: "read",
}
/** The key the CLI encrypts its session files with. Made here; the owner never sees it. */
const PASS_SESSION_KEY: VaultKey = {
  connector: "proton-pass",
  kind: "password",
  client: "read",
}

export type PassFailure =
  "no_token" | "sign_in_failed" | "not_readable" | "cli_unavailable" | "timeout"

export class PassError extends Error {
  readonly code: PassFailure

  constructor(code: PassFailure) {
    super(`Proton Pass could not be read: ${code}`)
    this.name = "PassError"
    this.code = code
  }
}

export type PassCli = {
  /** One field's value. `reason` goes in the access log the owner reads in Proton Pass. */
  read: (
    reference: Pick<PassKeyReference, "shareId" | "itemId" | "field">,
    reason: string
  ) => Promise<string>
  /** The active items the token can see, by title. No field is read. */
  items: () => Promise<GatePassItems>
  /** Drops the stored session, so the next call signs in with the token of the moment. */
  forget: () => Promise<void>
}

const TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const MAX_ITEMS = 500

type Ran = { code: number | null; stdout: string }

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The records under `key` of a `--output json` reply; undefined when it is not that shape. */
function records(text: string, key: string): Record<string, unknown>[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new PassError("not_readable")
  }
  const list: unknown = isRecord(parsed) ? parsed[key] : undefined
  if (!Array.isArray(list)) throw new PassError("not_readable")
  return list.filter(isRecord)
}

const titled = (value: unknown): string => {
  const text = typeof value === "string" ? value.trim().slice(0, 200) : ""
  return text === "" ? "(no name)" : text
}

export function createPassCli(options: {
  /** The path of the private copy while it still has the pinned bytes (`installFileHelperCopy`). */
  binary: () => Promise<string | undefined>
  vault: Vault
  /** A directory of the gate's own; created `0700`, emptied before each sign-in. */
  sessionDir: string
  timeoutMs?: number
}): PassCli {
  const { vault, sessionDir } = options
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  // One call at a time: the CLI's session files are not made for two writers.
  let last: Promise<unknown> = Promise.resolve()
  const queued = <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work, work)
    last = next.catch(() => undefined)
    return next
  }

  async function sessionKey(): Promise<string> {
    const stored = await vault.get(PASS_SESSION_KEY)
    if (stored !== undefined) return stored
    const made = randomBytes(32).toString("hex")
    await vault.set(PASS_SESSION_KEY, made)
    return made
  }

  async function invoke(
    args: readonly string[],
    extra: Record<string, string>
  ): Promise<Ran> {
    const binary = await options.binary()
    if (binary === undefined) throw new PassError("cli_unavailable")
    await mkdir(sessionDir, { recursive: true, mode: 0o700 })
    return run(
      binary,
      args,
      {
        // Everything the CLI is told is here; nothing of the gate's own environment is passed on.
        HOME: sessionDir,
        PROTON_PASS_SESSION_DIR: sessionDir,
        PROTON_PASS_KEY_PROVIDER: "env",
        PROTON_PASS_ENCRYPTION_KEY: await sessionKey(),
        PROTON_PASS_DISABLE_TELEMETRY: "1",
        PROTON_PASS_NO_UPDATE_CHECK: "1",
        ...extra,
      },
      sessionDir,
      timeoutMs
    )
  }

  async function signIn(): Promise<void> {
    const token = await vault.get(PASS_TOKEN_KEY)
    if (token === undefined) throw new PassError("no_token")
    await rm(sessionDir, { recursive: true, force: true })
    const { code } = await invoke(["login"], {
      PROTON_PASS_PERSONAL_ACCESS_TOKEN: token,
    })
    if (code !== 0) throw new PassError("sign_in_failed")
  }

  /**
   * Runs a command, signing in once when it fails: a session lasts two hours, and the CLI reports
   * a lapsed one only by failing. With no token stored nothing runs, even on a live session.
   */
  async function command(
    args: readonly string[],
    extra: Record<string, string> = {}
  ): Promise<string> {
    if ((await vault.get(PASS_TOKEN_KEY)) === undefined)
      throw new PassError("no_token")
    const first = await invoke(args, extra)
    if (first.code === 0) return first.stdout
    await signIn()
    const second = await invoke(args, extra)
    if (second.code !== 0) throw new PassError("not_readable")
    return second.stdout
  }

  return {
    read: (reference, reason) =>
      queued(async () => {
        const text = await command(
          [
            "item",
            "view",
            // `--flag=value`, so no value can be read as a flag of its own. Ids, never names: the
            // CLI takes the first of several items with one name.
            `--share-id=${reference.shareId}`,
            `--item-id=${reference.itemId}`,
            `--field=${reference.field}`,
          ],
          { PROTON_PASS_AGENT_REASON: reason }
        )
        const value = text.replace(/\r?\n$/, "")
        if (value === "") throw new PassError("not_readable")
        return value
      }),

    items: () =>
      queued(async () => {
        const vaults = records(
          await command(["vault", "list", "--output=json"]),
          "vaults"
        )
        const items: GatePassItems["items"] = []
        for (const vaultEntry of vaults) {
          const shareId = vaultEntry["share_id"]
          if (typeof shareId !== "string") continue
          const listed = records(
            await command([
              "item",
              "list",
              `--share-id=${shareId}`,
              "--filter-state=active",
              "--output=json",
            ]),
            "items"
          )
          for (const item of listed) {
            const itemId = item["id"]
            if (typeof itemId !== "string" || items.length >= MAX_ITEMS)
              continue
            items.push({
              shareId,
              itemId,
              vault: titled(vaultEntry["name"]),
              title: titled(item["title"]),
            })
          }
        }
        const checked = validateGatePassItems({ items })
        if (!checked.ok) throw new PassError("not_readable")
        return checked.value
      }),

    forget: () =>
      queued(() => rm(sessionDir, { recursive: true, force: true })),
  }
}
