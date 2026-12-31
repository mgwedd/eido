import { spawn } from "node:child_process"
import { once } from "node:events"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import type { Server } from "node:http"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { validateStackTrial } from "@eido/schemas"
import type { StackTrial } from "@eido/schemas"
import { BRIDGE_PASSWORD_KEY } from "./internal/bridge/bridge"
import { createTestCertificate } from "./internal/bridge/test-certificate"
import { BEFORE_RULES } from "./internal/access/before-rules.test-support"
import { ASSISTANT_TOKEN_KEY } from "./internal/assistant/link"
import { append } from "./internal/audit"
import { canonicalize, payloadHash } from "./internal/canonical"
import {
  ControlStoreLockedError,
  MemoryControlStore,
} from "./internal/control-checkpoint"
import { CLEAN_DB_FILE } from "./internal/clean/store"
import { STAND_INS_DB_FILE } from "./internal/stand-ins/store"
import {
  CONTROL_SCHEMA_VERSION,
  openControlDb,
  userVersion,
} from "./internal/control-db"
import { FILE_HELPER_COPY_PREFIX } from "./internal/files/file-helper-copy"
import { VAPID_KEY } from "./internal/push-crypto"
import { sample, socketAddress, WEBAUTHN } from "./internal/test-fixtures"
import { InMemoryVault } from "./internal/vault/vault"
import type { VaultKey } from "./internal/vault/vault"
import {
  CONTROL_DB_FILE,
  CONTROL_LOCK_FILE,
  GATE_LOG_FILE,
  gateConfig,
  runGate,
  runTrial,
} from "./main"

/** Whether a gate has its lock on this file now. */
function gateHolds(path: string): boolean {
  const lock = new DatabaseSync(path, { timeout: 0 })
  try {
    lock.exec("BEGIN EXCLUSIVE")
    return false
  } catch {
    return true
  } finally {
    lock.close()
  }
}

// The trial start (ADR 0029). A live start of the gate, step by step: unlocks the keychain, opens
// and migrates the database, verifies the audit chain, holds the database to the protected
// checkpoint (or writes the first one), loads the policy (audit rows), rejects waiting changes
// with no writer and fails unstarted emails, makes the profile-audit and push keys, copies the
// file helper and pass-cli, reconciles the Bridge pin, listens on the data-plane, control and
// phone ports, starts the egress proxy, goes on with a clearing of the inbox, dials the assistant
// relay and asks the supervisor how the last update ended. A trial does the first five as reads and none of the rest.

const COMMIT = "b".repeat(40)
type Env = Record<string, string>

let dir: string
let dataDir: string
let dbPath: string
let store: CountingStore
let vault: RecordingVault
const closers: (() => Promise<unknown> | void)[] = []

class CountingStore extends MemoryControlStore {
  saves = 0
  override save(value: string): void {
    this.saves += 1
    super.save(value)
  }
}

/** A vault that records every write, and refuses it when a trial must not write. */
class RecordingVault extends InMemoryVault {
  writes: string[] = []
  readOnly = false
  private wrote(verb: string, key: VaultKey): void {
    this.writes.push(`${verb} ${key.connector}`)
    if (this.readOnly) throw new Error("a trial wrote the vault")
  }
  override set(key: VaultKey, secret: string): Promise<void> {
    this.wrote("set", key)
    return super.set(key, secret)
  }
  override delete(key: VaultKey): Promise<void> {
    this.wrote("delete", key)
    return super.delete(key)
  }
}

beforeEach(() => {
  // The gate runs no helper through a link, and the Mac's temporary directory is behind one.
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "eido-trial-")))
  dataDir = join(dir, "gate")
  dbPath = join(dataDir, CONTROL_DB_FILE)
  store = new CountingStore()
  vault = new RecordingVault()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const close of closers.splice(0).reverse()) await close()
  rmSync(dir, { recursive: true, force: true })
})

/** A loopback or socket server that counts what reaches it and answers 503. */
async function counter(
  listen: (server: Server) => void
): Promise<{ hits: string[]; port: number }> {
  const hits: string[] = []
  const server = createServer((request, response) => {
    hits.push(`${request.method} ${request.url}`)
    response.writeHead(503, { "content-type": "application/json" })
    response.end("{}")
  })
  listen(server)
  await once(server, "listening")
  closers.push(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  return {
    hits,
    port: typeof address === "object" && address !== null ? address.port : 0,
  }
}

/** A loopback port nothing listens on now. */
async function freePort(): Promise<number> {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  server.close()
  await once(server, "close")
  if (typeof address !== "object" || address === null)
    throw new Error("no port")
  return address.port
}

const connects = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port })
    socket.once("connect", () => {
      socket.destroy()
      resolve(true)
    })
    socket.once("error", () => resolve(false))
  })

/** The smallest configuration a gate starts with, with a phone port and its commit. */
const base = (): Env => ({
  EIDO_GATE_DATA_DIR: dataDir,
  EIDO_GATE_SOCKET: socketAddress(dir, "gate.sock"),
  EIDO_GATE_CONTROL_SOCKET: socketAddress(dir, "control.sock"),
  EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
  EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
  EIDO_GATE_PHONE_PORT: "0",
  EIDO_RUNNING_COMMIT: COMMIT,
})

const keychain = (): Env => ({
  EIDO_GATE_KEYCHAIN_PATH: join(dir, "gate.keychain-db"),
})

async function trial(
  env: Env,
  unlock: () => Promise<void> = () => Promise.resolve()
): Promise<{ port: number; answer: StackTrial }> {
  const running = await runTrial(
    env,
    () => vault,
    () => store,
    unlock
  )
  closers.push(running.close)
  const reply = await fetch(`http://127.0.0.1:${running.port}/trial`)
  const checked = validateStackTrial(await reply.json())
  if (reply.status !== 200 || !checked.ok) throw new Error("no trial answer")
  return { port: running.port, answer: checked.value }
}

const live = async (env: Env) => {
  const gate = await runGate(
    gateConfig(env),
    undefined,
    () => vault,
    () => store,
    () => Promise.resolve()
  )
  closers.push(gate.close)
  return gate
}

/** Every row of every table, and the schema, as one value to compare. */
function contents(path = dbPath): unknown {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db
      .prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")
      .all()
      .map(({ type, name, sql }) => ({
        name,
        sql,
        rows:
          type === "table"
            ? db.prepare(`SELECT * FROM "${String(name)}"`).all()
            : [],
      }))
  } finally {
    db.close()
  }
}

/** Work a live start does on its own: an email that was let go and never started. */
function leaveUnstartedEmail(): void {
  const db = openControlDb(dbPath)
  const intent = sample("email.send")
  db.prepare(
    "INSERT INTO intents (id, kind, payload_json, payload_hash, tier, state, origin, created_at) VALUES ('left', 'email.send', ?, ?, 'auto', 'approved', 'reactive', ?)"
  ).run(canonicalize(intent), payloadHash(intent), new Date().toISOString())
  db.prepare(
    "INSERT INTO bridge_password_pin (singleton, certificate_sha256) VALUES (1, ?)"
  ).run("0".repeat(64))
  db.close()
}

describe("a trial of the whole gate", () => {
  it("answers and changes nothing, where a live start does all of it", async () => {
    const certificate = createTestCertificate()
    closers.push(certificate.cleanup)
    const helper = join(dir, "eido-files")
    writeFileSync(helper, "#!/bin/sh\n")
    chmodSync(helper, 0o755)
    const relay = await counter((server) => server.listen(0, "127.0.0.1"))
    const supervisorSocket = socketAddress(dir, "supervisor.sock")
    const supervisor = await counter((server) =>
      server.listen(supervisorSocket)
    )
    const egressPort = await freePort()
    const env: Env = {
      ...base(),
      ...keychain(),
      EIDO_GATE_KEYCHAIN_UNLOCK: "stdin",
      EIDO_GATE_SUPERVISOR_SOCKET: supervisorSocket,
      EIDO_PUSH_VAPID_SUBJECT: "mailto:ops@example.invalid",
      EIDO_FILE_HELPER_PATH: helper,
      EIDO_FILE_HELPER_SHA256: createHash("sha256")
        .update(readFileSync(helper))
        .digest("hex"),
      EIDO_BRIDGE_HOST: "127.0.0.1",
      EIDO_BRIDGE_IMAP_PORT: "1143",
      EIDO_BRIDGE_SMTP_PORT: "1025",
      EIDO_BRIDGE_USERNAME: "owner@example.com",
      EIDO_BRIDGE_TLS: "starttls",
      EIDO_BRIDGE_CERT_PATH: certificate.certPath,
      EIDO_BRIDGE_CERT_SHA256: certificate.sha256,
      EIDO_GOOGLE_CLIENT_ID: "client.apps.example.invalid",
      EIDO_GATE_EGRESS_PORT: String(egressPort),
      EIDO_ASSISTANT_RELAY_URL: `http://127.0.0.1:${relay.port}`,
    }
    // The database of a gate that ran before, with work a live start would pick up.
    const { close } = await runGate(
      gateConfig({ ...base(), ...keychain() }),
      undefined,
      () => vault,
      () => store,
      () => Promise.resolve()
    )
    await close()
    leaveUnstartedEmail()
    await vault.set(BRIDGE_PASSWORD_KEY, "synthetic-password")
    await vault.set(ASSISTANT_TOKEN_KEY, "synthetic-token")
    const before = contents()
    const record = store.value
    vault.writes = []
    store.saves = 0
    vault.readOnly = true
    let unlocked = 0

    const { port, answer } = await trial(env, () => {
      unlocked += 1
      return Promise.resolve()
    })
    expect(answer).toEqual({
      ok: true,
      commit: COMMIT,
      schema: CONTROL_SCHEMA_VERSION,
    })
    expect(unlocked).toBe(1)
    // No part of the gate that acts by itself had time to start later either.
    await new Promise((resolve) => setTimeout(resolve, 100))
    for (const [method, path] of [
      ["GET", "/passkey/status"],
      ["GET", "/approvals"],
      ["POST", "/auth/login/options"],
      ["POST", "/update/complete"],
      ["POST", "/trial"],
      ["GET", "/connect/google/callback"],
    ] as const) {
      const reply = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { "content-type": "application/json" },
      })
      expect([path, reply.status]).toEqual([path, 503])
    }
    expect(contents()).toEqual(before)
    expect([vault.writes, store.saves, store.value]).toEqual([[], 0, record])
    if (process.platform !== "win32") {
      expect(existsSync(env["EIDO_GATE_SOCKET"] ?? "")).toBe(false)
      expect(existsSync(env["EIDO_GATE_CONTROL_SOCKET"] ?? "")).toBe(false)
    }
    expect(await connects(egressPort)).toBe(false)
    expect(relay.hits).toEqual([])
    expect(supervisor.hits).toEqual([])
    const files = readdirSync(dataDir)
    expect(gateHolds(join(dataDir, CONTROL_LOCK_FILE))).toBe(false)
    expect(
      files.filter((name) => name.startsWith(FILE_HELPER_COPY_PREFIX))
    ).toEqual([])

    // The same settings, live: every probe above can see what it looks for.
    vault.readOnly = false
    await live(env)
    await vi.waitFor(() => {
      expect(relay.hits).not.toEqual([])
      expect(supervisor.hits).toContain("GET /update")
    })
    expect(contents()).not.toEqual(before)
    expect(vault.writes).toEqual([
      `set ${VAPID_KEY.connector}`,
      `delete ${BRIDGE_PASSWORD_KEY.connector}`,
    ])
    if (process.platform !== "win32") {
      expect(existsSync(env["EIDO_GATE_SOCKET"] ?? "")).toBe(true)
      expect(existsSync(env["EIDO_GATE_CONTROL_SOCKET"] ?? "")).toBe(true)
    }
    expect(await connects(egressPort)).toBe(true)
    const running = readdirSync(dataDir)
    expect(gateHolds(join(dataDir, CONTROL_LOCK_FILE))).toBe(true)
    expect(
      running.filter((name) => name.startsWith(FILE_HELPER_COPY_PREFIX))
    ).toHaveLength(1)
  })

  it("keeps the migrations it made", async () => {
    mkdirSync(dataDir, { recursive: true })
    // What an owner's Mac had before the access rules.
    const old = new DatabaseSync(dbPath)
    old.exec(BEFORE_RULES.sql)
    expect(userVersion(old)).toBeLessThan(CONTROL_SCHEMA_VERSION)
    old.close()
    const { answer } = await trial(base())
    expect(answer).toMatchObject({ ok: true, schema: CONTROL_SCHEMA_VERSION })
    const db = new DatabaseSync(dbPath)
    expect(userVersion(db)).toBe(CONTROL_SCHEMA_VERSION)
    db.close()
  })

  it("brings the text cleaner's file up to date and deletes nothing in it", async () => {
    const env = { ...base(), ...keychain() }
    const cleanPath = join(dataDir, CLEAN_DB_FILE)
    // With no vault there is no cleaner, and no file is left for one.
    expect((await trial(base())).answer.ok).toBe(true)
    expect(existsSync(cleanPath)).toBe(false)
    expect((await trial(env)).answer.ok).toBe(true)
    const db = new DatabaseSync(cleanPath)
    expect(userVersion(db)).toBe(1)
    // Its day has passed: a live start deletes it, a trial that may be undone does not.
    db.exec(
      "INSERT INTO saved VALUES ('WXV', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', x'00')"
    )
    db.close()
    const before = contents(cleanPath)
    expect((await trial(env)).answer.ok).toBe(true)
    expect(contents(cleanPath)).toEqual(before)
    // A live start replaces a damaged file, so it is no reason to stay on the old version.
    writeFileSync(
      cleanPath,
      "not a database at all, but long enough to be read"
    )
    expect((await trial(env)).answer.ok).toBe(true)
    expect(readFileSync(cleanPath, "utf8")).toContain("not a database")
  })

  it("brings the list of hidden people up to date, and will not replace one from a newer eido", async () => {
    const env = { ...base(), ...keychain() }
    const path = join(dataDir, STAND_INS_DB_FILE)
    // With no vault nobody is given a stand-in, and no file is left for a list.
    expect((await trial(base())).answer.ok).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect((await trial(env)).answer.ok).toBe(true)
    const db = new DatabaseSync(path)
    expect(userVersion(db)).toBe(1)
    db.exec("PRAGMA user_version = 2")
    db.close()
    const before = contents(path)
    expect((await trial(env)).answer).toMatchObject({
      ok: false,
      problem: "database",
    })
    expect(contents(path)).toEqual(before)
  })

  it("stores no first checkpoint for a gate that never ran", async () => {
    const { answer } = await trial({ ...base(), ...keychain() })
    expect(answer.ok).toBe(true)
    expect([store.saves, store.value]).toEqual([0, undefined])
  })
})

describe("what a trial refuses", () => {
  /** The `trial_failed` line of the gate's log. */
  const logged = (): string =>
    readFileSync(join(dataDir, GATE_LOG_FILE), "utf8")
      .split("\n")
      .filter((line) => line.includes("trial_failed"))
      .join("\n")

  const failsAs = async (env: Env, problem: StackTrial["problem"]) => {
    const { answer } = await trial(env)
    expect(answer).toMatchObject({ ok: false, problem, commit: COMMIT })
    return answer
  }

  it("settings this version cannot read, without touching the database", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    const answer = await failsAs(
      { ...base(), EIDO_GATE_SIMPLEFIN: "yes" },
      "settings"
    )
    expect(answer.schema).toBe(0)
    expect(String(stderr.mock.calls[0]?.[0])).toContain("EIDO_GATE_SIMPLEFIN")
    stderr.mockRestore()
    expect(existsSync(dbPath)).toBe(false)
  })

  it("a push subject no push service takes, and a stored push key that is not one", async () => {
    const env = {
      ...base(),
      ...keychain(),
      EIDO_PUSH_VAPID_SUBJECT: "not-an-address",
    }
    await failsAs(env, "settings")
    await vault.set(VAPID_KEY, "not-a-key")
    await failsAs(
      { ...env, EIDO_PUSH_VAPID_SUBJECT: "mailto:ops@example.invalid" },
      "settings"
    )
  })

  it("a file of saved texts that a newer eido wrote", async () => {
    const env = { ...base(), ...keychain() }
    await trial(env)
    const db = new DatabaseSync(join(dataDir, CLEAN_DB_FILE))
    db.exec("PRAGMA user_version = 2")
    db.close()
    await failsAs(env, "database")
    expect(logged()).toContain("database")
  })

  it("a keychain that does not unlock, and one that is locked", async () => {
    const env = {
      ...base(),
      ...keychain(),
      EIDO_GATE_KEYCHAIN_UNLOCK: "stdin",
    }
    const { answer } = await trial(env, () =>
      Promise.reject(new Error("rejected"))
    )
    expect(answer).toMatchObject({ ok: false, problem: "checkpoint" })
    store.load = () => {
      throw new ControlStoreLockedError()
    }
    await failsAs(env, "checkpoint")
    // A live start audits the lock; a trial leaves no row.
    const db = new DatabaseSync(dbPath, { readOnly: true })
    expect(db.prepare("SELECT count(*) AS n FROM audit_log").get()).toEqual({
      n: 0,
    })
    db.close()
  })

  it("a database that does not match its checkpoint", async () => {
    const env = { ...base(), ...keychain() }
    await (await live(env)).close()
    closers.pop()
    const db = openControlDb(dbPath)
    db.prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES ('planted', 'AAAA', 0, ?)"
    ).run(new Date().toISOString())
    db.close()
    await failsAs(env, "checkpoint")
    expect(logged()).toContain("control_state_mismatch")
    expect(gateHolds(join(dataDir, CONTROL_LOCK_FILE))).toBe(false)
  })

  it("a migration that breaks the audit chain, but no chain that was broken before it", async () => {
    mkdirSync(dataDir, { recursive: true })
    const db = openControlDb(dbPath)
    for (let n = 0; n < 3; n++)
      append(db, {
        actor: "system",
        action: "policy.loaded",
        target: "permissions",
        detailHash: "0".repeat(64),
      })
    const breaks =
      "DROP TRIGGER audit_log_no_update; UPDATE audit_log SET target = 'edited' WHERE seq = 2"
    // The last migration of the version that is tried, which stands in for a bad one.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with .call on the database
    const { exec } = DatabaseSync.prototype
    db.exec(`PRAGMA user_version = ${CONTROL_SCHEMA_VERSION - 1}`)
    db.close()
    const spy = vi
      .spyOn(DatabaseSync.prototype, "exec")
      .mockImplementation(function (this: DatabaseSync, sql: string) {
        exec.call(this, sql.includes("CREATE") ? breaks : sql)
      })
    try {
      expect((await failsAs(base(), "database")).schema).toBe(
        CONTROL_SCHEMA_VERSION
      )
    } finally {
      spy.mockRestore()
    }
    expect(logged()).toContain("prev_hash_mismatch")
    // It is broken now, and the version that runs starts with it as well.
    expect((await trial(base())).answer.ok).toBe(true)
    await live(base())
  })

  it("a database from a newer version, and one that is none", async () => {
    mkdirSync(dataDir, { recursive: true })
    openControlDb(dbPath).close()
    const newer = new DatabaseSync(dbPath)
    newer.exec(`PRAGMA user_version = ${CONTROL_SCHEMA_VERSION + 1}`)
    newer.close()
    expect((await failsAs(base(), "database")).schema).toBe(
      CONTROL_SCHEMA_VERSION + 1
    )
    writeFileSync(dbPath, "not a database")
    expect((await failsAs(base(), "database")).schema).toBe(0)
  })

  it.skipIf(process.platform === "win32")(
    "a file helper that is not the pinned one, or that anyone can replace",
    async () => {
      const helper = join(dir, "eido-files")
      writeFileSync(helper, "#!/bin/sh\n")
      chmodSync(helper, 0o755)
      const pinned = createHash("sha256")
        .update(readFileSync(helper))
        .digest("hex")
      const env = (sha256: string) => ({
        ...base(),
        EIDO_FILE_HELPER_PATH: helper,
        EIDO_FILE_HELPER_SHA256: sha256,
      })
      expect((await trial(env(pinned))).answer.ok).toBe(true)
      await failsAs(env("0".repeat(64)), "helper")
      chmodSync(helper, 0o777)
      await failsAs(env(pinned), "helper")
      chmodSync(helper, 0o755)
      const link = join(dir, "link")
      symlinkSync(dir, link)
      const linked = {
        ...env(pinned),
        EIDO_FILE_HELPER_PATH: join(link, "eido-files"),
      }
      await failsAs(linked, "helper")
      // As a live start does: an update is never held back by a helper that eido runs today.
      await expect(live(linked)).rejects.toThrow("owner-controlled")
    }
  )

  it("to run without a port to answer on", async () => {
    const env = base()
    delete env["EIDO_GATE_PHONE_PORT"]
    await expect(runTrial(env)).rejects.toThrow(
      "a trial needs EIDO_GATE_PHONE_PORT"
    )
    expect(existsSync(dataDir)).toBe(false)
  })
})

describe.skipIf(process.platform === "win32")("the gate process", () => {
  const start = (env: Env) =>
    spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        "./src/ts-hooks.ts",
        "./src/main.ts",
      ],
      {
        cwd: join(__dirname, ".."),
        env,
        stdio: ["ignore", "ignore", "pipe"],
      }
    )

  it("starts as a trial with EIDO_TRIAL=1 and stops on SIGTERM", async () => {
    const port = await freePort()
    const child = start({
      ...base(),
      EIDO_GATE_PHONE_PORT: String(port),
      EIDO_TRIAL: "1",
    })
    closers.push(() => void child.kill("SIGKILL"))
    const reply = await vi.waitFor(
      () => fetch(`http://127.0.0.1:${port}/trial`),
      { timeout: 20_000, interval: 100 }
    )
    expect(await reply.json()).toEqual({
      ok: true,
      commit: COMMIT,
      schema: CONTROL_SCHEMA_VERSION,
    })
    expect(existsSync(base()["EIDO_GATE_SOCKET"] ?? "")).toBe(false)
    child.kill("SIGTERM")
    expect(await once(child, "exit")).toEqual([0, null])
  }, 30_000)

  it("does not start at all when EIDO_TRIAL is anything else", async () => {
    const child = start({ ...base(), EIDO_TRIAL: "yes" })
    closers.push(() => void child.kill("SIGKILL"))
    const errors: Buffer[] = []
    child.stderr.on("data", (chunk: Buffer) => errors.push(chunk))
    await once(child, "close")
    expect(child.exitCode).toBe(1)
    expect(Buffer.concat(errors).toString("utf8")).toContain(
      "EIDO_TRIAL must be 1 or unset"
    )
    expect(existsSync(dataDir)).toBe(false)
  }, 30_000)
})
