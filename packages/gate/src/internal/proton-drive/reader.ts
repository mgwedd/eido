import { spawn } from "node:child_process"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { validateGateProtonDriveListing } from "@eido/schemas"
import type { GateProtonDriveListing } from "@eido/schemas"

// How the gate reads a shared Proton Drive folder (ADR 0022): in a process of its own, because
// Proton's SDK and the OpenPGP library under it are far more code than the gate may hold. The
// process gets one link on standard input. Node's permission model lets it read its own source
// and packages and nothing else, write nothing and start nothing, so a flaw in that code finds
// neither the vault nor the control database. Its replies are parsed as untrusted.

/** What the reader can answer when it fails; `packages/proton-drive/src/errors.ts`. */
const FAILURES = [
  "bad_link",
  "link_refused",
  "not_view_only",
  "not_a_folder",
  "not_listed",
  "too_large",
  "unreadable",
  "unreachable",
  "rate_limited",
  "too_many_requests",
  "not_a_read",
] as const
export type DriveFailure =
  (typeof FAILURES)[number] | "no_link" | "timeout" | "reader_failed"

export class DriveError extends Error {
  readonly code: DriveFailure

  constructor(code: DriveFailure) {
    super(`Proton Drive could not be read: ${code}`)
    this.name = "DriveError"
    this.code = code
  }
}

export type DriveLink = { token: string; key: string; password?: string }

export type DriveReader = {
  /** What the folder holds now. Opens the link afresh each time. */
  list: (link: DriveLink) => Promise<GateProtonDriveListing>
  /** One file the folder's last listing met, as base64. */
  read: (link: DriveLink, file: string) => Promise<string>
  /** Ends the running process, if any. */
  close: () => void
}

/** 8 MiB of content in base64, with room for the reply around it. */
const MAX_REPLY_BYTES = 12 * 1024 * 1024
const OPEN_MS = 60_000
const LIST_MS = 5 * 60_000
const READ_MS = 2 * 60_000
/** How long an open folder waits for the next read before its process is ended. */
const IDLE_MS = 60_000

const APP = resolve(fileURLToPath(import.meta.url), "../../../../../..")

/** The command that runs the reader, with what the process may touch. */
export function readerCommand(app: string = APP): {
  command: string
  args: string[]
  cwd: string
} {
  const own = join(app, "packages", "proton-drive")
  return {
    command: process.execPath,
    args: [
      "--disable-warning=ExperimentalWarning",
      "--max-old-space-size=512",
      "--permission",
      ...[
        join(app, "node_modules"),
        own,
        join(app, "packages", "proton-crypto"),
      ].map((directory) => `--allow-fs-read=${join(directory, "/")}`),
      "--import",
      "./src/sdk-hooks.ts",
      "./src/main.ts",
    ],
    cwd: own,
  }
}

type Reply = Record<string, unknown>

/** One running reader: a line in, a line out, in order. */
type Session = {
  key: string
  ask: (request: Record<string, unknown>, timeoutMs: number) => Promise<Reply>
  end: () => void
}

function startSession(
  key: string,
  { command, args, cwd }: ReturnType<typeof readerCommand>,
  onUnreachable: (host: string) => void
): Session {
  let child: ChildProcessWithoutNullStreams | undefined
  let waiting:
    | { resolve: (reply: Reply) => void; reject: (error: DriveError) => void }
    | undefined
  let ended = false
  let chunks: Buffer[] = []
  let size = 0

  function stop(code: DriveFailure) {
    ended = true
    child?.kill("SIGKILL")
    waiting?.reject(new DriveError(code))
    waiting = undefined
    chunks = []
  }

  function take(line: string) {
    const current = waiting
    waiting = undefined
    if (current === undefined) return stop("reader_failed")
    let reply: unknown
    try {
      reply = JSON.parse(line)
    } catch {
      reply = undefined
    }
    if (typeof reply !== "object" || reply === null || !("ok" in reply)) {
      current.reject(new DriveError("reader_failed"))
      return stop("reader_failed")
    }
    if (reply.ok === true) return current.resolve({ ...reply })
    const code = "code" in reply ? reply.code : undefined
    if ("host" in reply && typeof reply.host === "string") {
      // A host name and nothing else, since this goes to the log.
      if (/^[a-z0-9.-]{1,240}\.proton\.me$/.test(reply.host))
        onUnreachable(reply.host)
    }
    current.reject(
      new DriveError(
        FAILURES.find((known) => known === code) ?? "reader_failed"
      )
    )
  }

  try {
    // Nothing of the gate's environment is passed on, and what it prints as errors is dropped.
    child = spawn(command, args, { cwd, env: {}, shell: false, stdio: "pipe" })
  } catch {
    ended = true
  }
  child?.stderr.resume()
  child?.stdin.on("error", () => stop("reader_failed"))
  child?.on("error", () => stop("reader_failed"))
  child?.on("close", () => stop("reader_failed"))
  child?.stdout.on("data", (chunk: Buffer) => {
    if (ended) return
    size += chunk.length
    if (size > MAX_REPLY_BYTES) return stop("too_large")
    const end = chunk.indexOf(10)
    if (end === -1) {
      chunks.push(chunk)
      return
    }
    // One question is under way at a time, so nothing may follow the reply's own line.
    const line = Buffer.concat([...chunks, chunk.subarray(0, end)])
    chunks = []
    size = 0
    if (end !== chunk.length - 1) return stop("reader_failed")
    take(line.toString("utf8"))
  })

  return {
    key,
    ask: (request, timeoutMs) =>
      new Promise<Reply>((resolve, reject) => {
        if (ended || child === undefined || waiting !== undefined)
          return reject(new DriveError("reader_failed"))
        const timer = setTimeout(() => stop("timeout"), timeoutMs)
        waiting = {
          resolve: (reply) => {
            clearTimeout(timer)
            resolve(reply)
          },
          reject: (error) => {
            clearTimeout(timer)
            reject(error)
          },
        }
        child.stdin.write(`${JSON.stringify(request)}\n`)
      }),
    end: () => stop("reader_failed"),
  }
}

export function createDriveReader(
  options: {
    command?: ReturnType<typeof readerCommand>
    idleMs?: number
    timeoutMs?: number
    /** Told the storage host a file's content could not be fetched from. */
    onUnreachable?: (host: string) => void
  } = {}
): DriveReader {
  const command = options.command ?? readerCommand()
  const limit = (ms: number) => options.timeoutMs ?? ms
  let session: Session | undefined
  let idle: NodeJS.Timeout | undefined
  // One question at a time: the process holds one folder.
  let last: Promise<unknown> = Promise.resolve()
  const queued = <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work, work)
    last = next.catch(() => undefined)
    return next
  }

  function close() {
    clearTimeout(idle)
    session?.end()
    session = undefined
  }

  /** Runs the work with an idle process ended after it, or at once when it failed. */
  async function used<T>(work: () => Promise<T>): Promise<T> {
    clearTimeout(idle)
    try {
      const result = await work()
      idle = setTimeout(close, options.idleMs ?? IDLE_MS)
      idle.unref()
      return result
    } catch (error) {
      // A file that cannot be read says nothing about the next one.
      if (
        error instanceof DriveError &&
        ["not_listed", "too_large", "unreadable"].includes(error.code) &&
        session !== undefined
      ) {
        idle = setTimeout(close, options.idleMs ?? IDLE_MS)
        idle.unref()
      } else close()
      throw error
    }
  }

  async function open(
    link: DriveLink
  ): Promise<{ open: Session; listing: GateProtonDriveListing }> {
    close()
    const started = startSession(
      JSON.stringify(link),
      command,
      options.onUnreachable ?? (() => undefined)
    )
    session = started
    await started.ask(
      {
        op: "open",
        url: `https://drive.proton.me/urls/${link.token}#${link.key}`,
        ...(link.password === undefined ? {} : { password: link.password }),
      },
      limit(OPEN_MS)
    )
    const { files, unreadable, truncated } = await started.ask(
      { op: "list" },
      limit(LIST_MS)
    )
    const listing = validateGateProtonDriveListing({
      files,
      unreadable,
      truncated,
    })
    if (!listing.ok) throw new DriveError("reader_failed")
    return { open: started, listing: listing.value }
  }

  return {
    list: (link) => queued(() => used(async () => (await open(link)).listing)),
    read: (link, file) =>
      queued(() =>
        used(async () => {
          const ready =
            session?.key === JSON.stringify(link)
              ? session
              : (await open(link)).open
          const { data } = await ready.ask(
            { op: "read", id: file },
            limit(READ_MS)
          )
          if (typeof data !== "string") throw new DriveError("reader_failed")
          return data
        })
      ),
    close,
  }
}
