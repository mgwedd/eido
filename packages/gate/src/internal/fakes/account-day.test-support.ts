import { execFileSync, spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs"
import { request } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { vi } from "vitest"
import {
  validateConnectorManifest,
  validateGatePrepareApproval,
} from "@eido/schemas"
import type { ConnectorManifest } from "@eido/schemas"
import { runGate } from "../../main"
import type { GateConfig, RunningGate } from "../../main"
import { BRIDGE_PASSWORD_KEY } from "../bridge/bridge"
import { rawMessage, startFakeBridge } from "../bridge/fake-bridge"
import type { FakeBridge } from "../bridge/fake-bridge"
import { claimSimpleFin } from "../connect/simplefin-claim"
import { createIntentClient } from "../client"
import { runningGate, reloadPolicy } from "../runtime"
import {
  WEBAUTHN,
  assertion,
  deviceChallenge,
  sample,
  signedPin,
  socketAddress,
  testAuthenticator,
} from "../test-fixtures"
import type { TestAuthenticator } from "../test-fixtures"
import { FileVault } from "../vault/file-vault"
import { createFakeGmailApi } from "./fake-gmail-api.test-support"
import type { FakeGmailApi } from "./fake-gmail-api.test-support"
import {
  ACCESS_TOKEN_LIFETIME_MS,
  createFakeClock,
  createFakeGoogleOAuth,
} from "./fake-google-oauth.test-support"
import type { FakeClock, FakeGoogle } from "./fake-google-oauth.test-support"
import {
  FAKE_SIMPLEFIN_HOST,
  createFakeSimpleFin,
} from "./fake-simplefin.test-support"
import type { FakeSimpleFin } from "./fake-simplefin.test-support"

// The account-day harness (#1096, #812): the gate runs in this process; core runs as the child
// process it runs as in production, started by path (the gate cannot import core). Every account
// behind them is a fake: Proton Bridge over local IMAP and SMTP, and Google, Gmail and SimpleFIN
// behind a stubbed global `fetch` that routes by host. The clock is one fake clock that the gate
// and the fakes share. `runScriptedDay` plays one day and checks, at the end, that every write the
// fake accounts saw was an intent the gate executed (and, for the kinds that need approval, one
// the owner approved). Test support only: every address, id and secret is synthetic.

const HERE = dirname(fileURLToPath(import.meta.url))
const CORE = join(HERE, "..", "..", "..", "..", "core")
const CORE_MAIN = join(CORE, "src", "main.ts")
// `--import` takes a module specifier: on Windows a bare `D:\...` path is read as a URL scheme.
const CORE_HOOKS = pathToFileURL(join(CORE, "src", "ts-hooks.ts")).href
const CORE_MANIFEST_SCRIPT = join(CORE, "scripts", "connector-manifest.ts")
const NODE_FLAGS = ["--disable-warning=ExperimentalWarning", "--import"]

const READY_TIMEOUT_MS = 30_000
const POLL_MS = 100

export const PROTON_USER = "assistant@example.invalid"
const BRIDGE_PASSWORD = "synthetic-bridge-secret-day"
const GMAIL_ADDRESS = "owner@example.com"
const CLIENT = {
  clientId: "synthetic-harness-client",
  clientSecret: "synthetic-harness-secret",
  // Production status, so the seven-day Testing expiry does not end the day early.
  status: "production",
} as const

const INBOX_MESSAGE_ID = "<original@example.invalid>"

export type StepName =
  "mail_sync" | "draft" | "trash" | "bank_sync" | "token_refresh"

export type World = {
  clock: FakeClock
  google: FakeGoogle
  gmail: FakeGmailApi
  simplefin: FakeSimpleFin
  bridge: FakeBridge
  gate: RunningGate
  config: GateConfig
  /** The refresh token the gate's read client holds for Gmail. */
  gmailRefreshToken: string
  dataDir: string
  /** The real `fetch`, for calls to loopback servers. */
  realFetch: typeof fetch
  core: CoreProcess | undefined
  /** The owner, signed in on the phone listener. */
  owner: Owner
  stop: () => Promise<void>
}

export type Owner = {
  key: TestAuthenticator
  /** The `Cookie` header of the owner's browser: the gate's session and the one core takes. */
  cookie: string
}

export type CoreProcess = {
  child: ChildProcess
  url: string
  stop: () => Promise<void>
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until<T>(
  what: string,
  check: () => T | undefined | Promise<T | undefined>,
  child?: ChildProcess
): Promise<T> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (child !== undefined && child.exitCode !== null)
      throw new Error(
        `${what}: the process exited with ${String(child.exitCode)}`
      )
    const found = await check()
    if (found !== undefined) return found
    await sleep(POLL_MS)
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** The manifest core itself declares for a connector, as `connector-manifest` prints it. */
function coreManifest(name: string): ConnectorManifest {
  const out = execFileSync(
    process.execPath,
    [...NODE_FLAGS, CORE_HOOKS, CORE_MANIFEST_SCRIPT, name],
    { env: { EIDO_PROTON_USERNAME: PROTON_USER }, encoding: "utf8" }
  )
  const checked = validateConnectorManifest(JSON.parse(out))
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

const urlOf = (input: Parameters<typeof fetch>[0]): string =>
  input instanceof Request ? input.url : input.toString()

/** Starts the data plane as a child process with only the variables it is allowed to see. */
async function startCore(
  world: Pick<World, "dataDir" | "config">,
  extra: Record<string, string>
): Promise<CoreProcess> {
  const log = join(world.dataDir, "data-plane.log")
  rmSync(log, { force: true })
  const child = spawn(
    process.execPath,
    [...NODE_FLAGS, CORE_HOOKS, CORE_MAIN],
    {
      env: {
        EIDO_DATA_DIR: world.dataDir,
        EIDO_GATE_SOCKET: world.config.socketPath,
        EIDO_CORE_PORT: "0",
        ...extra,
      },
      stdio: ["ignore", "ignore", "inherit"],
    }
  )
  const port = await until(
    "the data plane to listen",
    () => {
      if (!existsSync(log)) return undefined
      for (const line of readFileSync(log, "utf8").split("\n")) {
        if (!line.includes('"event":"listening"')) continue
        const entry: unknown = JSON.parse(line)
        const value =
          typeof entry === "object" && entry !== null && "port" in entry
            ? Number(entry.port)
            : Number.NaN
        if (Number.isInteger(value) && value > 0) return value
      }
      return undefined
    },
    child
  )
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve()
    else child.once("exit", () => resolve())
  })
  return {
    child,
    url: `http://127.0.0.1:${String(port)}`,
    stop: async () => {
      child.kill("SIGTERM")
      await exited
    },
  }
}

/** One JSON call to core's API. */
export async function coreCall(
  world: World,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; body: unknown }> {
  if (world.core === undefined) throw new Error("core is not running")
  const response = await world.realFetch(`${world.core.url}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      cookie: world.owner.cookie,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return {
    status: response.status,
    body: text === "" ? undefined : JSON.parse(text),
  }
}

function dataRows(world: World, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(join(world.dataDir, "eido-data.db"), {
    readOnly: true,
  })
  try {
    // Core is writing to the same file; wait for its lock instead of failing the poll.
    db.exec("PRAGMA busy_timeout = 5000")
    return db.prepare(sql).all()
  } finally {
    db.close()
  }
}

/** Builds the world: fake accounts, the gate against them, and core's first-run entity. */
export async function startWorld(): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), "eido-day-"))
  const realFetch = globalThis.fetch
  const clock = createFakeClock(Date.now())
  const gmail = createFakeGmailApi({
    emailAddress: GMAIL_ADDRESS,
    messages: [
      {
        id: "g-1",
        threadId: "t-1",
        raw: rawMessage({
          messageId: "<gmail-one@example.com>",
          subject: "Gmail inbox message",
          body: "lorem ipsum",
          from: "Ada Sender <ada@example.com>",
          to: GMAIL_ADDRESS,
        }),
      },
    ],
  })
  const google = createFakeGoogleOAuth({
    now: clock.now,
    clients: [CLIENT],
    api: gmail.api,
  })
  const simplefin = createFakeSimpleFin({ now: clock.now })
  const claimed = await claimSimpleFin(simplefin.setupToken, simplefin.fetch)
  if (!claimed.ok) throw new Error(`SimpleFIN claim failed: ${claimed.reason}`)
  const bridge = await startFakeBridge({
    username: PROTON_USER,
    password: BRIDGE_PASSWORD,
    mailboxes: {
      INBOX: {
        uidValidity: 1700000001,
        uidNext: 5,
        messages: [
          {
            uid: 4,
            raw: rawMessage({
              messageId: INBOX_MESSAGE_ID,
              subject: "Proton inbox message",
              body: "lorem ipsum",
            }),
            flags: [],
          },
        ],
      },
      Drafts: { uidValidity: 1700000002, uidNext: 1, messages: [] },
      Trash: { uidValidity: 1700000003, uidNext: 1, messages: [] },
    },
  })

  const gmailRefreshToken = google.issueRefreshToken(CLIENT.clientId)
  const vaultPath = join(dir, "vault", "dev.json")
  const vault = new FileVault({ path: vaultPath, devFlag: true })
  await vault.set(BRIDGE_PASSWORD_KEY, BRIDGE_PASSWORD)
  await vault.set(
    { connector: "gmail", client: "read", kind: "refresh_token" },
    gmailRefreshToken
  )
  await vault.set(
    { connector: "gmail", client: "read", kind: "api_key" },
    CLIENT.clientSecret
  )
  await vault.set(
    { connector: "simplefin", client: "read", kind: "api_key" },
    claimed.accessUrl
  )

  // The internet: the three Google and SimpleFIN hosts go to the fakes, anything else (the
  // gate's own loopback listeners, core) to the real `fetch`.
  vi.stubGlobal(
    "fetch",
    (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const host = new URL(urlOf(input)).hostname
      if (host === "oauth2.googleapis.com" || host === "gmail.googleapis.com")
        return google.fetch(input, init)
      if (host === FAKE_SIMPLEFIN_HOST) return simplefin.fetch(input, init)
      return realFetch(input, init)
    }
  )

  const config: GateConfig = {
    dataDir: join(dir, "gate"),
    socketPath: socketAddress(dir, "gate.sock"),
    controlSocketPath: socketAddress(dir, "control.sock"),
    webAuthn: WEBAUTHN,
    phone: { host: "127.0.0.1", port: 0, basePath: "", allowedHosts: [] },
    bridge: {
      config: {
        host: "127.0.0.1",
        imapPort: bridge.imapPort,
        smtpPort: bridge.smtpPort,
        tls: "none",
        username: PROTON_USER,
        searchFolders: ["INBOX"],
      },
      vault: { kind: "file", path: vaultPath, devFlag: true },
    },
    egress: {
      vault: { kind: "file", path: vaultPath, devFlag: true },
      port: 0,
      clientIds: { gmail: CLIENT.clientId },
      basicUrlConnectors: ["simplefin"],
    },
    profileAudit: {
      vault: { kind: "file", path: vaultPath, devFlag: true },
      epoch: "harness",
    },
  }
  const gate = await runGate(config, () => new Date(clock.now()))

  const world: World = {
    clock,
    google,
    gmail,
    simplefin,
    bridge,
    gate,
    config,
    gmailRefreshToken,
    dataDir: join(dir, "data"),
    realFetch,
    core: undefined,
    owner: await signInOwner(gate, clock),
    stop: async () => {
      await world.core?.stop()
      await gate.close()
      await bridge.close()
      vi.unstubAllGlobals()
      rmSync(dir, { recursive: true, force: true })
    },
  }
  try {
    mkdirSync(world.dataDir, { recursive: true, mode: 0o700 })
    // The manifests are the ones core declares. Gmail's write operations are left out: Proton
    // pins the same intent kinds, and one kind under two connectors is refused as ambiguous.
    const gmailManifest = coreManifest("gmail")
    for (const manifest of [
      coreManifest("proton-mail"),
      {
        ...gmailManifest,
        operations: gmailManifest.operations.filter(
          (op) => op.effect === "read"
        ),
      },
      coreManifest("simplefin"),
    ])
      signedPin(runningGate().db, manifest)
    reloadPolicy()

    // First run: core needs a default entity before any sync will store anything.
    world.core = await startCore(world, {})
    const created = await coreCall(world, "POST", "/entities", {
      kind: "personal",
      name: "Harness",
      tag: "harness",
    })
    const entityId = idOf(created.body)
    if (created.status >= 300 || entityId === undefined)
      throw new Error(
        `entity create failed: ${String(created.status)} ${JSON.stringify(created.body)}`
      )
    const chosen = await coreCall(world, "PUT", "/default-entity", { entityId })
    if (chosen.status >= 300)
      throw new Error(`default entity failed: ${String(chosen.status)}`)
    await world.core.stop()
    world.core = undefined
  } catch (error) {
    await world.stop()
    throw error
  }
  return world
}

function idOf(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined
  if ("id" in body && typeof body.id === "string") return body.id
  if ("entityId" in body && typeof body.entityId === "string")
    return body.entityId
  return undefined
}

type Answer = {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: unknown
}

function send(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, method, path, headers, setHost: false },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8")
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: raw === "" ? undefined : JSON.parse(raw),
          })
        })
      }
    )
    req.on("error", reject)
    req.end(body === undefined ? "" : JSON.stringify(body))
  })
}

function phoneOf(gate: RunningGate) {
  const { phone } = gate
  if (phone === undefined) throw new Error("the phone listener is not running")
  return {
    port: phone.port,
    headers: {
      host: `127.0.0.1:${String(phone.port)}`,
      "content-type": "application/json",
    },
  }
}

/** Enrols a passkey for the owner and signs in with it on the phone listener. */
async function signInOwner(
  gate: RunningGate,
  clock: FakeClock
): Promise<Owner> {
  const phone = phoneOf(gate)
  const { headers } = phone
  const auth = testAuthenticator()
  runningGate()
    .db.prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
    )
    .run(auth.credentialId, auth.publicKey, new Date(clock.now()).toISOString())
  const options = await send(phone.port, "POST", "/auth/login/options", headers)
  const challenge =
    typeof options.body === "object" &&
    options.body !== null &&
    "challenge" in options.body
      ? String(options.body.challenge)
      : ""
  const login = await send(phone.port, "POST", "/auth/login", headers, {
    assertion: assertion(auth, challenge),
  })
  if (login.status !== 200)
    throw new Error(`phone sign-in: ${String(login.status)}`)
  const cookie = [login.headers["set-cookie"] ?? []]
    .flat()
    .flatMap((set) => set.split(";").slice(0, 1))
    .join("; ")
  return { key: auth, cookie }
}

/** Approves one pending intent as the owner. */
async function approveOnPhone(world: World, intentId: string): Promise<void> {
  const phone = phoneOf(world.gate)
  const { headers } = phone
  const { key, cookie } = world.owner
  const prepared = await send(
    phone.port,
    "POST",
    `/approvals/${intentId}/nonce`,
    { ...headers, cookie }
  )
  const checked = validateGatePrepareApproval(prepared.body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  const decision = await send(
    phone.port,
    "POST",
    `/approvals/${intentId}/decision`,
    { ...headers, cookie },
    {
      intentId,
      decision: "approved",
      nonce: checked.value.nonce,
      assertion: assertion(
        key,
        deviceChallenge(
          checked.value.payloadHash,
          intentId,
          checked.value.nonce
        )
      ),
    }
  )
  if (decision.status !== 200)
    throw new Error(`approval refused: ${String(decision.status)}`)
}

export type DayOptions = {
  /** Runs at the start of a step, so a test can plant a fault the day must then catch. */
  seed?: Partial<Record<StepName, (world: World) => void | Promise<void>>>
}

export type DayReport = {
  /** `source` of every document core indexed from the mail accounts. */
  documentSources: string[]
  transactions: number
  tokenCalls: number
}

/** Reads through the gate's egress proxy as core does: a target URL and a connector name. */
function proxyRead(world: World, connector: string, target: string) {
  const port = world.gate.egress?.port
  if (port === undefined) throw new Error("the egress proxy is not running")
  return world.realFetch(`http://127.0.0.1:${String(port)}/`, {
    method: "GET",
    headers: { "x-eido-connector": connector, "x-eido-target": target },
  })
}

/**
 * One day: sync both mail accounts, draft and trash on Proton (the trash through the phone
 * approval), sync a bank, and refresh Gmail's access token an hour later. Throws at the first
 * step that does not do what a day should, and at the end if a fake account saw a write that no
 * approved or auto-tier intent explains.
 */
export async function runScriptedDay(
  world: World,
  options: DayOptions = {}
): Promise<DayReport> {
  const seed = async (step: StepName) => {
    await options.seed?.[step]?.(world)
  }
  const intents = createIntentClient({ socketPath: world.config.socketPath })

  await seed("mail_sync")
  world.core = await startCore(world, {
    EIDO_GMAIL_PROXY_URL: `http://127.0.0.1:${String(world.gate.egress?.port)}`,
    EIDO_SIMPLEFIN_PROXY_URL: `http://127.0.0.1:${String(world.gate.egress?.port)}`,
    EIDO_PROTON_USERNAME: PROTON_USER,
  })
  const documentSources = await until(
    "both mail accounts to be indexed",
    () => {
      const sources = dataRows(world, "SELECT DISTINCT source FROM documents")
        .map((row) => String(row["source"]))
        .sort()
      return sources.includes("gmail") && sources.includes("proton")
        ? sources
        : undefined
    },
    world.core.child
  )

  await seed("draft")
  const draft = await intents.propose({
    intent: sample("email.draft", {
      to: ["guest@example.invalid"],
      subject: "Agenda",
      body: "Synthetic agenda",
    }),
    origin: "reactive",
  })
  if (draft.state !== "executed")
    throw new Error(`the draft did not run: ${draft.state}`)

  await seed("trash")
  const trash = await intents.propose({
    intent: sample("email.trash", { messageIds: [INBOX_MESSAGE_ID] }),
    origin: "reactive",
  })
  if (trash.state !== "pending")
    throw new Error(`the trash ran without approval: ${trash.state}`)
  await approveOnPhone(world, trash.id)

  await seed("bank_sync")
  const entityId = idOf(
    listOf((await coreCall(world, "GET", "/entities")).body, "entities")[0]
  )
  if (entityId === undefined) throw new Error("core lists no entity")
  await bankSync(world)
  const accounts = listOf(
    (await coreCall(world, "GET", "/connectors/simplefin/accounts")).body,
    "accounts"
  )
  if (accounts.length === 0) throw new Error("the bank sync stored no accounts")
  for (const account of accounts) {
    const assigned = await coreCall(
      world,
      "PUT",
      "/connectors/simplefin/assignments",
      { accountId: idOf(account), entityId }
    )
    if (assigned.status !== 200)
      throw new Error(`account assignment: ${String(assigned.status)}`)
  }
  await bankSync(world)
  const transactions = listOf(
    (await coreCall(world, "GET", "/transactions")).body,
    "transactions"
  )
  if (transactions.length === 0)
    throw new Error("the bank sync stored no transactions")

  await seed("token_refresh")
  const before = world.google.tokenCalls().length
  world.clock.advanceMs(ACCESS_TOKEN_LIFETIME_MS + 60_000)
  const read = await proxyRead(
    world,
    "gmail",
    "https://gmail.googleapis.com/gmail/v1/users/me/profile"
  )
  if (read.status !== 200)
    throw new Error(
      `the Gmail token refresh stopped: the proxy answered ${String(read.status)}`
    )
  const tokenCalls = world.google.tokenCalls()
  if (tokenCalls.length <= before || tokenCalls.at(-1)?.outcome !== "ok")
    throw new Error("the Gmail token was not refreshed")

  assertNoUnapprovedWrites(world)
  return {
    documentSources,
    transactions: transactions.length,
    tokenCalls: tokenCalls.length,
  }
}

function listOf(body: unknown, key: string): unknown[] {
  if (typeof body !== "object" || body === null) return []
  const list: unknown = Reflect.get(body, key)
  return Array.isArray(list) ? list : []
}

async function bankSync(world: World): Promise<void> {
  const synced = await coreCall(world, "POST", "/connectors/simplefin/sync")
  const status =
    typeof synced.body === "object" &&
    synced.body !== null &&
    "status" in synced.body
      ? synced.body.status
      : undefined
  if (synced.status !== 200 || status !== "synced")
    throw new Error(`the bank sync did not run: ${JSON.stringify(synced.body)}`)
}

/**
 * Every write a fake account saw must be one intent the gate executed, and every executed intent
 * of an approval-tier kind must carry an approval the owner signed. A write that arrives any
 * other way (straight at Bridge, a Gmail POST, a SimpleFIN write) has no intent behind it.
 */
export function assertNoUnapprovedWrites(world: World): void {
  const seen = new Map<string, number>()
  const count = (kind: string) => seen.set(kind, (seen.get(kind) ?? 0) + 1)
  for (const command of world.bridge.imapCommands) {
    if (/^APPEND /i.test(command)) count("email.draft")
    else if (/^UID MOVE /i.test(command)) count("email.trash")
    else if (/^(UID )?(STORE|EXPUNGE|COPY)\b/i.test(command))
      count(`imap:${command}`)
  }
  world.bridge.sent.forEach(() => count("email.send"))
  for (const write of world.gmail.writes())
    count(`gmail:${write.method} ${write.path}`)
  for (const call of world.simplefin.calls)
    if (call.method !== "GET" && call.url.includes("/simplefin/accounts"))
      count(`simplefin:${call.method}`)

  const executed = runningGate()
    .db.prepare(
      `SELECT i.kind AS kind, i.tier AS tier,
         (SELECT a.decision FROM approvals a WHERE a.intent_id = i.id AND a.signature IS NOT NULL) AS decision
       FROM intents i WHERE i.state = 'executed'`
    )
    .all()
  const done = new Map<string, number>()
  for (const row of executed) {
    const kind = String(row["kind"])
    done.set(kind, (done.get(kind) ?? 0) + 1)
    if (row["tier"] === "approval" && row["decision"] !== "approved")
      throw new Error(`an ${kind} ran without a signed approval`)
  }
  for (const [kind, n] of seen)
    if ((done.get(kind) ?? 0) !== n)
      throw new Error(
        `unapproved write: ${String(n)} ${kind} reached an account, ${String(done.get(kind) ?? 0)} intents executed`
      )
}
