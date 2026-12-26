import { spawn } from "node:child_process"
import { once } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import type { Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { validateStackTrial } from "@eido/schemas"
import type { StackTrial } from "@eido/schemas"
import { MIGRATIONS, openIndex, SCHEMA_VERSION } from "./index/schema"
import { openDataDb } from "./ledger/db"
import { LEDGER_SCHEMA_VERSION } from "./ledger/migration"
import {
  DATA_DB_FILE,
  DATA_PLANE_ENV,
  DATA_PLANE_LOG_FILE,
  dataPlaneConfig,
  launchPlan,
  runDataPlane,
  runTrial,
} from "./main"

// The trial start (ADR 0025). A live start of core, step by step: re-runs itself with only its own
// variables, reads the settings, makes the parser's scratch directory, opens and migrates the
// database, makes the stores' own tables (conversations, context packs, reply drafts, confirm
// cards, failed proposals) and the conversation search file, asks the gate for the first entity,
// starts a timer for each connector (Gmail, Proton Mail, Apple calendars, Drive, Things, Messages,
// SimpleFIN, files, Proton Drive), the extraction backfill, triage, the morning brief and the
// assistant's work poll, connects to the model when something asks, and listens. A trial does the
// first four and none of the rest.

const COMMIT = "b".repeat(40)
const SCHEMA = SCHEMA_VERSION * 1000 + LEDGER_SCHEMA_VERSION
type Env = Record<string, string>

let dir: string
let dataDir: string
let dbPath: string
const closers: (() => Promise<unknown> | void)[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-core-trial-"))
  dataDir = join(dir, "data")
  dbPath = join(dataDir, DATA_DB_FILE)
  mkdirSync(dataDir)
})

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  rmSync(dir, { recursive: true, force: true })
})

/** A server that counts what reaches it; it takes an audit row, and answers 503 to the rest. */
async function counter(
  listen: (server: Server) => void
): Promise<{ hits: string[]; port: number }> {
  const hits: string[] = []
  const server = createServer((request, response) => {
    hits.push(`${request.method} ${request.url?.split("?")[0]}`)
    const audit = request.url === "/audit"
    response.writeHead(audit ? 201 : 503, {
      "content-type": "application/json",
    })
    response.end(audit ? JSON.stringify({ seq: 1 }) : "{}")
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

const base = (): Env => ({
  EIDO_DATA_DIR: dataDir,
  EIDO_GATE_SOCKET: join(dir, "gate.sock"),
  EIDO_CORE_PORT: "0",
  EIDO_RUNNING_COMMIT: COMMIT,
})

async function trial(env: Env): Promise<{ port: number; answer: StackTrial }> {
  const running = await runTrial(env)
  closers.push(running.close)
  const reply = await fetch(`http://127.0.0.1:${running.port}/trial`)
  const checked = validateStackTrial(await reply.json())
  if (reply.status !== 200 || !checked.ok) throw new Error("no trial answer")
  return { port: running.port, answer: checked.value }
}

/** Every row of every table, and the schema, as one value to compare. */
function contents(): unknown {
  const db = new DatabaseSync(dbPath, { readOnly: true })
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

const logged = (): string =>
  readFileSync(join(dataDir, DATA_PLANE_LOG_FILE), "utf8")

describe("a trial of core", () => {
  it.skipIf(process.platform === "win32")(
    "answers and changes nothing, where a live start does all of it",
    async () => {
      const gate = await counter((server) =>
        server.listen(join(dir, "gate.sock"))
      )
      const outside = await counter((server) => server.listen(0, "127.0.0.1"))
      const url = `http://127.0.0.1:${outside.port}`
      const env: Env = {
        ...base(),
        EIDO_LLAMA_HOST: "127.0.0.1",
        EIDO_LLAMA_PORT: String(outside.port),
        EIDO_GMAIL_PROXY_URL: url,
        EIDO_DRIVE_PROXY_URL: url,
        EIDO_SIMPLEFIN_PROXY_URL: url,
        EIDO_PROTON_USERNAME: "owner@example.com",
        EIDO_APPLE_CALENDARS: "*",
        EIDO_FILES_SYNC: "1",
        EIDO_EXTRACTION_BACKFILL_CONFIG: JSON.stringify({ enabled: true }),
      }
      // A database that was in use, with a table a store made outside the migrations.
      const db = openDataDb(dbPath)
      db.exec(
        "CREATE TABLE context_packs (kept TEXT); INSERT INTO context_packs VALUES ('as it was')"
      )
      db.close()
      const before = contents()

      const { port, answer } = await trial(env)
      expect(answer).toEqual({ ok: true, commit: COMMIT, schema: SCHEMA })
      // The first tick of every timer is due at once in a live start.
      await new Promise((resolve) => setTimeout(resolve, 100))
      for (const [method, path] of [
        ["GET", "/connectors/health"],
        ["GET", "/documents"],
        ["POST", "/ask"],
        ["POST", "/trial"],
      ] as const) {
        const reply = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
        })
        expect([path, reply.status]).toEqual([path, 503])
      }
      expect(contents()).toEqual(before)
      expect([gate.hits, outside.hits]).toEqual([[], []])
      expect(readdirSync(dataDir)).not.toContain("conversation-index.db")

      // The same settings, live: every probe above can see what it looks for.
      const plane = runDataPlane(dataPlaneConfig(env), env)
      closers.push(plane.close)
      await vi.waitFor(() => {
        expect(gate.hits).toEqual(
          expect.arrayContaining([
            "GET /assistant/work",
            "GET /connector-health",
            "GET /file-roots",
            "GET /proton-drive/folders",
            "POST /audit",
          ])
        )
        expect(outside.hits).toContain("GET /v1/models")
        expect(contents()).not.toEqual(before)
      })
      expect(readdirSync(dataDir)).toContain("conversation-index.db")
    }
  )

  it("keeps the migrations it made, of the index and of the ledger", async () => {
    const old = new DatabaseSync(dbPath)
    old.exec(MIGRATIONS[0] ?? "")
    old.exec("PRAGMA user_version = 1")
    old.close()
    expect((await trial(base())).answer).toMatchObject({
      ok: true,
      schema: SCHEMA,
    })
    const db = new DatabaseSync(dbPath, { readOnly: true })
    expect(db.prepare("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    })
    expect(db.prepare("SELECT version FROM ledger_schema").get()).toEqual({
      version: LEDGER_SCHEMA_VERSION,
    })
    db.close()
  })

  it("waits for somebody who reads the whole database, such as a backup, instead of giving up", async () => {
    const old = new DatabaseSync(dbPath)
    old.exec(MIGRATIONS[0] ?? "")
    old.exec("PRAGMA user_version = 1")
    old.close()
    const reader = spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--input-type=module",
        "-e",
        `import { DatabaseSync } from "node:sqlite"
         const db = new DatabaseSync(process.argv[1], { readOnly: true })
         db.exec("BEGIN")
         db.prepare("SELECT count(*) FROM sqlite_master").get()
         console.log("reading")
         setTimeout(() => db.close(), 6_000)`,
        dbPath,
      ],
      { stdio: ["ignore", "pipe", "inherit"] }
    )
    await once(reader.stdout, "data")
    expect((await trial(base())).answer).toMatchObject({
      ok: true,
      schema: SCHEMA,
    })
  }, 30_000)

  it("says what stopped a migration, also after SQLite rolled it back by itself", async () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with .call on the database
    const { exec } = DatabaseSync.prototype
    const spy = vi
      .spyOn(DatabaseSync.prototype, "exec")
      .mockImplementation(function (this: DatabaseSync, sql: string) {
        if (sql !== "COMMIT") return exec.call(this, sql)
        // What a full disk does.
        exec.call(this, "ROLLBACK")
        throw new Error("database or disk is full")
      })
    try {
      expect((await trial(base())).answer).toMatchObject({
        ok: false,
        problem: "database",
      })
    } finally {
      spy.mockRestore()
    }
    expect(logged()).toContain("database or disk is full")
  })

  it("accepts a ledger that waits for a default entity, as a live start does", async () => {
    const db = openIndex(dbPath)
    db.prepare(
      "INSERT INTO documents (sha256, source, source_ref, mime, ingested_at) VALUES (?, 'files', 'a', 'text/plain', ?)"
    ).run("a".repeat(64), "2026-12-24T08:00:00.000Z")
    db.close()
    expect((await trial(base())).answer).toMatchObject({
      ok: true,
      schema: SCHEMA_VERSION * 1000,
    })
    expect(logged()).toContain("ledger_pending")
  })
})

describe("what a trial of core refuses", () => {
  it("settings this version cannot read, without touching the database", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    const { answer } = await trial({ ...base(), EIDO_FILES_SYNC: "yes" })
    const said = String(stderr.mock.calls[0]?.[0])
    stderr.mockRestore()
    expect(answer).toEqual({
      ok: false,
      problem: "settings",
      commit: COMMIT,
      schema: 0,
    })
    expect(said).toContain("EIDO_FILES_SYNC")
    expect(existsSync(dbPath)).toBe(false)
  })

  it("a database from a newer version, and one that is no database", async () => {
    const db = openDataDb(dbPath)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
    db.close()
    const refused = { ok: false, problem: "database", schema: 0 }
    expect((await trial(base())).answer).toMatchObject(refused)
    expect(logged()).toContain("is newer than supported")
    writeFileSync(dbPath, "not a database")
    expect((await trial(base())).answer).toMatchObject(refused)
  })
})

describe("the environment of a trial", () => {
  it("survives the re-run that scrubs core's environment", () => {
    const plan = launchPlan(["node", "main.ts"], [], {
      ...base(),
      EIDO_TRIAL: "1",
      HOME: "/home/owner",
    })
    expect(DATA_PLANE_ENV).toContain("EIDO_TRIAL")
    expect(plan).toMatchObject({
      kind: "reexec",
      env: { EIDO_TRIAL: "1", EIDO_RUNNING_COMMIT: COMMIT },
    })
  })
})

describe.skipIf(process.platform === "win32")("the core process", () => {
  // One variable outside core's own list, so each start goes through the re-run.
  const start = (env: Env) =>
    spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        fileURLToPath(new URL("./ts-hooks.ts", import.meta.url)),
        fileURLToPath(new URL("./main.ts", import.meta.url)),
      ],
      { env: { ...env, HOME: dir }, stdio: ["ignore", "ignore", "pipe"] }
    )

  it("starts as a trial with EIDO_TRIAL=1 and stops on SIGTERM", async () => {
    const free = await counter((server) => server.listen(0, "127.0.0.1"))
    await closers.pop()?.()
    const child = start({
      ...base(),
      EIDO_CORE_PORT: String(free.port),
      EIDO_TRIAL: "1",
    })
    closers.push(() => void child.kill("SIGKILL"))
    const reply = await vi.waitFor(
      () => fetch(`http://127.0.0.1:${free.port}/trial`),
      { timeout: 20_000, interval: 100 }
    )
    expect(await reply.json()).toEqual({
      ok: true,
      commit: COMMIT,
      schema: SCHEMA,
    })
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
    expect(existsSync(dbPath)).toBe(false)
  }, 30_000)
})
