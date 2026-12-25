// What the host's checks may use: the environment, bounded commands, bounded requests and read-only
// files. Every command has a limit of its own, so a `tailscale`, `security`, `launchctl` or git that
// hangs costs one check a few seconds and never hangs the doctor.
import type { Fact, StackUpdate } from "@eido/schemas"

import type { ReadGreeting } from "../../bridge/health.ts"
import type { Fetch } from "../../tailscale/measure.ts"
import { pathsFor, type Env, type Platform } from "../config.ts"
import type { HelperName } from "../helper-source.ts"
import type { ReaderReply } from "../messages-reader-client.ts"
import type { Exec, RunResult } from "../ports.ts"
import type { FileStat } from "../settings.ts"

export type HostFiles = {
  exists: (path: string) => boolean
  read: (path: string) => string | undefined
  stat: (path: string) => FileStat | undefined
  /** The names in a directory; none when it is not there. */
  list: (dir: string) => string[]
  /** When the file last changed (epoch ms); undefined when it is not there. */
  modifiedAt: (path: string) => number | undefined
}

export type HostProbe = {
  platform: Platform
  /** The environment with stack.env applied. */
  env: Env
  home: string
  /** The user id launchd's gui domain is named by; undefined where there is none (Windows). */
  uid: number | undefined
  repoRoot: string
  /** `process.version`, for example `v24.3.0`. */
  nodeVersion: string
  exec: Exec
  fetch: Fetch
  files: HostFiles
  sha256: (path: string) => Promise<string>
  now: () => number
  /** Asks the Messages reader's socket for its `doctor` answer, as the owner (#1147). */
  readerDoctor: (socketPath: string) => Promise<ReaderReply>
  /** The bytes this user can still write on the volume holding `path`; undefined when it cannot be read. */
  freeBytes: (path: string) => number | undefined
  /** This machine's memory in bytes. */
  totalMemory: number
  /** The first line a local mail server sends. */
  greeting: ReadGreeting
  /** How updates stand, as the updater answers it (infra/update). */
  update: () => Promise<StackUpdate>
  /** The hash of the sources this eido would build a helper from. */
  helperSource: (helper: HelperName) => string | undefined
}

export type HostOptions = {
  /** Check the tailnet: Tailscale, the serve routes and the web app's own address. False for `--no-serve`. */
  serve: boolean
  /**
   * full: the terminal doctor; it may take seconds, and macOS may ask for a password.
   * look: the supervisor, each time the app looks: nothing slow, and nothing on the Mac's screen.
   * start: before a start or a restart, only what a start needs, quickly.
   */
  kind: "full" | "look" | "start"
  /** This start's gate unlocks its own keychain when a passphrase is stored (#1380). */
  unlocking?: boolean
}

export type Found = {
  fact: Fact
  /** What was seen, with paths and codes, for `--details` and for the log. Never leaves this Mac. */
  technical?: string
  /** The stack cannot start like this, so a start and an update stop here. */
  stopsStart?: true
}

/** How long one command may take before its check goes on without it. */
const COMMAND_LIMIT_MS = 4_000

/** What a command that was cut off answers, as `timeout(1)` does. */
export const TIMED_OUT = 124

/**
 * `exec` with a limit. The limit is passed on, so the real effect kills the child, and is kept here
 * too, for a child that does not even die.
 */
export const bounded =
  (exec: Exec, limitMs: number = COMMAND_LIMIT_MS): Exec =>
  async (command, args) => {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<RunResult>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            code: TIMED_OUT,
            stdout: "",
            stderr: `${command} did not answer within ${limitMs / 1000} s`,
          }),
        limitMs + 250
      )
    })
    try {
      return await Promise.race([exec(command, args, limitMs), late])
    } finally {
      clearTimeout(timer)
    }
  }

/** `env[key]`, or undefined when it is unset or empty. */
export const setting = (env: Env, key: string): string | undefined => {
  const value = env[key]
  return value === undefined || value === "" ? undefined : value
}

/** Why a command failed, for `technical`. */
export const reason = (run: RunResult): string =>
  run.stderr.trim() || `exit ${run.code}`

/** Whether the program itself is not on this Mac. */
export const notFound = (run: RunResult): boolean =>
  run.code === 127 || /ENOENT|command not found/.test(run.stderr)

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export function parseJson(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? "")
  } catch {
    return undefined
  }
}

/** The absolute paths a LaunchAgent's plist runs: its program and the files it is given. */
export function plistPaths(plist: string): string[] {
  const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(
    plist
  )?.[1]
  return [...(args ?? "").matchAll(/<string>(\/[^<]*)<\/string>/g)].map(
    ([, path]) => unescapeXml(path ?? "")
  )
}

/** The value of `key` in a plist's EnvironmentVariables. */
export const plistEnv = (plist: string, key: string): string | undefined => {
  const value = new RegExp(
    `<key>${key}</key>\\s*<string>([^<]*)</string>`
  ).exec(plist)?.[1]
  return value === undefined ? undefined : unescapeXml(value)
}

const unescapeXml = (text: string): string =>
  text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&")

/** The nearest directory at or above `path` that exists. */
export function nearestExisting(
  { platform, files }: Pick<HostProbe, "platform" | "files">,
  path: string
): string {
  const paths = pathsFor(platform)
  let existing = path
  while (!files.exists(existing) && paths.dirname(existing) !== existing)
    existing = paths.dirname(existing)
  return existing
}

export const list = (names: readonly string[]): string =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`

/** A day as a person says it, "December 23", in this Mac's time zone. */
export const day = (at: number): string =>
  new Date(at).toLocaleDateString("en-US", { month: "long", day: "numeric" })
