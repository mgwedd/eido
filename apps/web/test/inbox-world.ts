import { execFile, spawn } from "node:child_process"
import type { ChildProcess, StdioOptions } from "node:child_process"
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { vi } from "vitest"

// eido as it runs, for a test of the web client's own functions: core and the gate as two processes
// with their own databases, a stand-in Proton Bridge as a third, and a `fetch` that reaches them the
// way the browser does. Nothing is imported from core or the gate: their files are run by path, as
// packages/core/src/planes/spawn-planes.ts does. Every name, address and secret is invented.

const PACKAGES = join(import.meta.dirname, "../../../packages")
const HOST = "eido.example.ts.net"
const ORIGIN = `https://${HOST}`
const START_MS = 60_000
export const OWNER = "owner@example.org"

/** One made-up message, as packages/core/src/catch-up/made-up-mail.test-support.ts writes it. */
export type Mail = {
  what: string | null
  truth: string
  arrives: "before" | "unindexed" | "during"
  raw: string
}

/** What packages/gate/src/internal/mail-sort/proton-mailbox.test-support.ts takes and answers. */
export type Happening =
  | { does: "move"; mail: number; to: string }
  | { does: "star"; mail: number }
  | { does: "replace"; mail: number; from: string }
  | { does: "arrive"; mail: number }
export type Fault = {
  mail: number
  path: string
  verb: "COPY" | "MOVE" | "STORE"
  how: "drop-before" | "drop-after" | "refuse"
  kill?: number
}
/** A message: the mailboxes it is in, by their full path, and its flags. */
export type Kept = {
  paths: string[]
  seen: boolean
  starred: boolean
}
export type Look = {
  mail: Kept[]
  /** The messages in each mailbox, and how many were ever put there. */
  mailboxes: Record<string, { messages: number; uidsUsed: number }>
  /** The IMAP commands so far, without the ones that read messages. */
  commands: string[]
  sent: number
  takenOutFirst: number
  faultsLeft: number
}

export type World = {
  mail: Mail[]
  /** The mailbox as it is now, seen from Proton's side. */
  look: () => Promise<Look>
  /** What the owner does, and what breaks, from the next change of a message on. */
  plan: (happenings: Happening[], faults: Fault[]) => Promise<void>
  /** What the owner does now. */
  now: (happenings: Happening[]) => Promise<void>
  /** The gate's process, which a fault may kill, and its next one. */
  gatePid: () => number
  gateEnds: () => Promise<void>
  startGate: () => Promise<void>
  stopGate: () => Promise<void>
  /** How often the passkey was asked for a signature. */
  prompts: () => number
  close: () => Promise<void>
}

const flags = (source: string, file: string): string[] => [
  "--disable-warning=ExperimentalWarning",
  "--import",
  join(PACKAGES, source, "src/ts-hooks.ts"),
  join(PACKAGES, source, "src", file),
]

const ended = (child: ChildProcess): Promise<void> =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((resolve) => child.once("exit", () => resolve()))

export async function until<T>(
  what: string,
  ask: () => Promise<T | undefined>,
  limitMs: number,
  everyMs = 50
): Promise<T> {
  const end = Date.now() + limitMs
  for (;;) {
    const answer = await ask()
    if (answer !== undefined) return answer
    if (Date.now() > end) throw new Error(`waited too long: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, everyMs))
  }
}

/** The lines of one event in a process's own JSON log. */
function logged(file: string, event: string): Record<string, unknown>[] {
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.includes(`"event":"${event}"`))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

/** A program that is started again under the same name, and what it said when it went wrong. */
class Program {
  #child: ChildProcess | undefined
  #said = ""
  readonly #name: string
  readonly #args: string[]
  readonly #env: Record<string, string>

  constructor(name: string, args: string[], env: Record<string, string>) {
    this.#name = name
    this.#args = args
    this.#env = env
  }

  get child(): ChildProcess {
    if (this.#child === undefined) throw new Error(`${this.#name} never ran`)
    return this.#child
  }

  start(ipc = false): ChildProcess {
    const stdio: StdioOptions = ["ignore", "ignore", "pipe"]
    if (ipc) stdio.push("ipc")
    const child: ChildProcess = spawn(process.execPath, this.#args, {
      // Only what the program needs: nothing of the test runner's own environment.
      env: { ...this.#env, NODE_ENV: "production" },
      stdio,
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      this.#said += chunk.toString()
    })
    this.#child = child
    return child
  }

  /** Resolves with the port of the newest `event` in the log, once there are more of them. */
  async port(log: string, event: string, field: string): Promise<number> {
    const before = logged(log, event).length
    this.start()
    return until(
      `the start of ${this.#name}`,
      () => {
        if (this.child.exitCode !== null)
          throw new Error(`${this.#name} ended: ${this.#said}`)
        const lines = logged(log, event)
        return Promise.resolve(
          lines.length > before ? Number(lines.at(-1)?.[field]) : undefined
        )
      },
      START_MS
    )
  }

  async stop(): Promise<void> {
    if (this.#child === undefined) return
    this.#child.kill("SIGTERM")
    await ended(this.#child)
  }
}

/** The browser: its `fetch` on the app's own origin, with the cookies the gate sets. */
function browser(ports: { gate: number; core: number }) {
  const cookies = new Map<string, string>()
  const fetch = (url: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers)
    headers.set("host", HOST)
    headers.set("origin", ORIGIN)
    headers.set("sec-fetch-site", "same-origin")
    if (cookies.size > 0)
      headers.set(
        "cookie",
        [...cookies].map(([name, value]) => `${name}=${value}`).join("; ")
      )
    const body = typeof init.body === "string" ? init.body : ""
    headers.set("content-length", String(Buffer.byteLength(body)))
    return new Promise((resolve, reject) => {
      const request = httpRequest(
        {
          host: "127.0.0.1",
          port: url.startsWith("/api/gate/") ? ports.gate : ports.core,
          method: init.method ?? "GET",
          path: url,
          headers: Object.fromEntries(headers),
          agent: false,
        },
        (answer) => {
          for (const cookie of answer.headers["set-cookie"] ?? []) {
            const [pair = ""] = cookie.split(";")
            const at = pair.indexOf("=")
            cookies.set(pair.slice(0, at), pair.slice(at + 1))
          }
          const chunks: Buffer[] = []
          answer.on("data", (chunk: Buffer) => chunks.push(chunk))
          answer.on("error", () => reject(new TypeError("fetch failed")))
          answer.on("end", () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: answer.statusCode ?? 0,
                headers: { "content-type": "application/json" },
              })
            )
          )
        }
      )
      request.on("error", () => reject(new TypeError("fetch failed")))
      request.end(body)
    })
  }
  return fetch
}

/** A passkey of this device: a real ES256 key behind `navigator.credentials`. */
function passkey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  })
  const id = randomBytes(16)
  let signatures = 0
  class AssertionResponse {
    readonly authenticatorData: Uint8Array
    readonly clientDataJSON: Uint8Array
    readonly signature: Uint8Array
    constructor(challenge: ArrayBuffer) {
      signatures += 1
      const data = Buffer.alloc(37)
      createHash("sha256").update(HOST).digest().copy(data)
      // The owner was there, and was verified.
      data.writeUInt8(0x05, 32)
      data.writeUInt32BE(signatures, 33)
      this.authenticatorData = data
      this.clientDataJSON = Buffer.from(
        JSON.stringify({
          type: "webauthn.get",
          challenge: Buffer.from(challenge).toString("base64url"),
          origin: ORIGIN,
          crossOrigin: false,
        })
      )
      this.signature = sign(
        "sha256",
        Buffer.concat([
          data,
          createHash("sha256").update(this.clientDataJSON).digest(),
        ]),
        privateKey
      )
    }
  }
  class Credential {
    readonly rawId = id
    readonly response: AssertionResponse
    constructor(challenge: ArrayBuffer) {
      this.response = new AssertionResponse(challenge)
    }
  }
  vi.stubGlobal("AuthenticatorAssertionResponse", AssertionResponse)
  vi.stubGlobal("PublicKeyCredential", Credential)
  vi.stubGlobal("navigator", {
    credentials: {
      get: ({ publicKey: asked }: { publicKey: { challenge: ArrayBuffer } }) =>
        Promise.resolve(new Credential(asked.challenge)),
    },
  })
  return {
    prompts: () => signatures,
    enrolled: {
      credentialId: id.toString("base64url"),
      publicKey: publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64url"),
    },
  }
}

/**
 * Starts everything over a mailbox of about `size` messages, with access rules under which eido
 * may only look at mail from `onlyLook`. The owner is not signed in yet.
 */
export async function startWorld(
  size: number,
  onlyLook: string
): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), "eido-inbox-"))
  const at = (name: string): string => join(dir, name)
  const ports = { gate: 0, core: 0 }
  const programs: Program[] = []
  const close = async (): Promise<void> => {
    for (const program of [...programs].reverse()) await program.stop()
    vi.unstubAllGlobals()
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    mkdirSync(at("gate"), { mode: 0o700 })
    await promisify(execFile)(process.execPath, [
      ...flags("core", "catch-up/made-up-mail.test-support.ts"),
      String(size),
      at("mail.json"),
    ])
    const mail = JSON.parse(readFileSync(at("mail.json"), "utf8")) as Mail[]
    const key = passkey()

    const mailbox = new Program(
      "the mailbox",
      flags("gate", "internal/mail-sort/proton-mailbox.test-support.ts"),
      { PATH: process.env["PATH"] ?? "" }
    )
    programs.push(mailbox)
    const bridge = mailbox.start(true)
    let last: Promise<unknown> = Promise.resolve()
    /** One question at a time, so each answer is the answer to its question. */
    const ask = (request: object): Promise<unknown> => {
      const answered = last.then(
        () =>
          new Promise<unknown>((resolve, reject) => {
            bridge.once(
              "message",
              (reply: { value?: unknown; error?: string }) =>
                reply.error === undefined
                  ? resolve(reply.value)
                  : reject(new Error(reply.error))
            )
            bridge.send(request)
          })
      )
      last = answered.catch(() => undefined)
      return answered
    }
    const settings = (await ask({
      ask: "start",
      mail: at("mail.json"),
      username: OWNER,
      gateDir: at("gate"),
      vault: at("vault.json"),
      onlyLook,
      passkey: key.enrolled,
    })) as Record<string, string>

    const gate = new Program("the gate", flags("gate", "main.ts"), {
      ...settings,
      EIDO_GATE_DATA_DIR: at("gate"),
      EIDO_GATE_SOCKET: at("gate.sock"),
      EIDO_GATE_CONTROL_SOCKET: at("control.sock"),
      EIDO_GATE_PHONE_PORT: "0",
      EIDO_GATE_PHONE_BASE_PATH: "/api/gate",
      EIDO_GATE_PHONE_ALLOWED_HOSTS: HOST,
      EIDO_DEV_VAULT: "1",
      EIDO_GATE_VAULT_FILE: at("vault.json"),
      EIDO_WEBAUTHN_RP_ID: HOST,
      EIDO_WEBAUTHN_ORIGIN: ORIGIN,
    })
    programs.push(gate)
    const startGate = async (): Promise<void> => {
      ports.gate = await gate.port(at("gate/gate.log"), "started", "phonePort")
    }
    await startGate()

    const core = new Program("core", flags("core", "main.ts"), {
      EIDO_DATA_DIR: at("data"),
      EIDO_GATE_SOCKET: at("gate.sock"),
      EIDO_CORE_PORT: "0",
      EIDO_CORE_BASE_PATH: "/api/core",
      EIDO_CORE_ALLOWED_HOSTS: HOST,
      EIDO_PROTON_USERNAME: OWNER,
    })
    programs.push(core)
    ports.core = await core.port(at("data/data-plane.log"), "listening", "port")

    vi.stubGlobal("window", { location: { hostname: HOST } })
    vi.stubGlobal("fetch", browser(ports))
    return {
      mail,
      look: async () => (await ask({ ask: "look" })) as Look,
      plan: async (happenings, faults) => {
        await ask({ ask: "plan", happenings, faults })
      },
      now: async (happenings) => {
        await ask({ ask: "now", happenings })
      },
      gatePid: () => gate.child.pid ?? 0,
      gateEnds: () => ended(gate.child),
      startGate,
      stopGate: () => gate.stop(),
      prompts: key.prompts,
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
