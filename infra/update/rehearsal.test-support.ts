// A small Mac in a temp directory for the update's rehearsal: a git repository that holds this
// repo's real `infra/` and a gate, core and web of a few lines each, with real SQLite databases,
// real processes and real signals. Only what a Linux machine does not have is stood in for:
// launchctl, tailscale and `security` are small programs on the PATH, pnpm links this repo's own
// packages, and GitHub is a server on loopback. A few constants of the copied `infra/` are changed
// to point at them; a constant that moved fails the rehearsal.
import { execFileSync, spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer, request, type Server } from "node:http"
import { createServer as createTcp } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { CREDENTIAL_ID, RP_ID, type Device } from "./signing.test-support.ts"

const REPO = join(import.meta.dirname, "..", "..")

/** How a version of the small eido behaves. */
export type Behaviour = {
  schema: number
  /**
   * fails: half a migration is committed, then the gate dies. hangs: it migrates and never answers.
   * crashes: its trial is good, and once it is live it dies before it answers.
   */
  gate: "good" | "fails" | "hangs" | "crashes"
  /** It has a third database, next to the gate's, at this schema. */
  third?: number
}

const DATABASE = `
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
export function open(path: string, schema: number, how: string, tables: string) {
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec("PRAGMA journal_mode = WAL")
  const version = Number(db.prepare("PRAGMA user_version").get()?.["user_version"])
  if (version > schema) {
    console.error("the database is from a newer version")
    process.exit(3)
  }
  for (let next = version + 1; next <= schema; next++) {
    if (next === 1) db.exec(tables)
    else db.exec("ALTER TABLE notes ADD COLUMN v" + next + " TEXT")
    db.exec("PRAGMA user_version = " + next)
    if (next === schema && how === "fails" && next > 1) {
      db.exec("DELETE FROM notes")
      process.exit(1)
    }
  }
  return db
}
`

const gateSource = ({ schema, gate, third }: Behaviour) => `
import { rmSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { open } from "../../database.ts"
const env = process.env
const trial = env["EIDO_TRIAL"] === "1"
const how = ${JSON.stringify(gate)}
const db = open(join(env["EIDO_GATE_DATA_DIR"] ?? "", "eido-control.db"), ${String(schema)}, how,
  \`CREATE TABLE notes (text TEXT);
   CREATE TABLE audit_log (seq INTEGER PRIMARY KEY, actor TEXT, action TEXT, detail_hash TEXT, prev_hash TEXT);
   CREATE TABLE credentials (credential_id TEXT PRIMARY KEY, public_key TEXT, kind TEXT, revoked_at TEXT);
   INSERT INTO audit_log VALUES (1, 'owner', 'first', 'x', 'y');
   INSERT INTO notes (text) VALUES ('kept');\`)
${third === undefined ? "" : `open(join(env["EIDO_GATE_DATA_DIR"] ?? "", "eido-third.db"), ${String(third)}, "good", "CREATE TABLE notes (text TEXT)").close()`}
const routes: Record<string, unknown> = trial
  ? { "/trial": { ok: true, schema: ${String(schema)} } }
  : { "/passkey/status": { enrolled: true } }
const serve = (table: Record<string, unknown>) =>
  createServer((req, res) => {
    const body = table[req.url ?? ""]
    res.statusCode = body === undefined ? 503 : 200
    res.end(JSON.stringify(body ?? {}))
  })
if (!trial)
  db.exec("INSERT INTO audit_log (actor, action, detail_hash, prev_hash) VALUES ('system', 'policy.loaded', 'x', 'y')")
if (how === "crashes" && !trial) process.exit(1)
if (how === "hangs") setInterval(() => undefined, 1000)
else {
  serve(routes).listen(Number(env["EIDO_GATE_PHONE_PORT"]), "127.0.0.1")
  if (!trial)
    for (const name of ["EIDO_GATE_SOCKET", "EIDO_GATE_CONTROL_SOCKET"]) {
      const path = env[name] ?? ""
      rmSync(path, { force: true })
      serve({ "/audit/control": { enforced: true, denied: null } }).listen(path)
    }
}
process.on("SIGTERM", () => { db.close(); process.exit(0) })
`

const coreSource = ({ schema }: Behaviour) => `
import { createServer } from "node:http"
import { join } from "node:path"
import { open } from "../../database.ts"
const env = process.env
const db = open(join(env["EIDO_DATA_DIR"] ?? "", "eido-data.db"), ${String(schema)}, "good",
  \`CREATE TABLE notes (text TEXT);
   CREATE TABLE ledger_schema (id INTEGER PRIMARY KEY, version INTEGER);
   INSERT INTO ledger_schema VALUES (1, 1);
   INSERT INTO notes (text) VALUES ('mail');\`)
const known = env["EIDO_TRIAL"] === "1" ? "/trial" : "/healthz"
createServer((req, res) => {
  res.statusCode = req.url === known ? 200 : 503
  res.end(JSON.stringify({ ok: true, schema: ${String(schema)} }))
}).listen(Number(env["EIDO_CORE_PORT"]), "127.0.0.1")
process.on("SIGTERM", () => { db.close(); process.exit(0) })
`

/** What `next start` is here: it answers with the build it serves. */
const WEB = `
const { createServer } = require("node:http")
const { readFileSync } = require("node:fs")
const build = readFileSync(process.env.EIDO_WEB_DIST_DIR + "/BUILD_ID", "utf8")
createServer((req, res) => res.end(build)).listen(Number(process.argv[process.argv.indexOf("-p") + 1]), "127.0.0.1")
`

const PNPM = `#!/bin/sh
set -e
[ "$(cat "$HOME/held-back-packages" 2>/dev/null)" != "$(git rev-parse HEAD)" ] || { echo "no answer from the registry" >&2; exit 1; }
case "$1" in
  install)
    while [ "$(cat "$HOME/held-install" 2>/dev/null)" = "$(git rev-parse HEAD)" ]; do sleep 0.1; done
    mkdir -p node_modules infra/node_modules/@eido apps/web/node_modules/next/dist/bin
    ln -sfn "${REPO}/packages/schemas" infra/node_modules/@eido/schemas
    ln -sfn "${REPO}/packages/gate" infra/node_modules/@eido/gate
    cp apps/web/next.txt apps/web/node_modules/next/dist/bin/next
    touch node_modules/.modules.yaml ;;
  turbo)
    while [ "$(cat "$HOME/held-build" 2>/dev/null)" = "$(git rev-parse HEAD)" ]; do sleep 0.1; done
    mkdir -p apps/web/.next
    git rev-parse HEAD > apps/web/.next/BUILD_ID ;;
  *) exit 64 ;;
esac
`

/** The real git, which stops before it tidies its list of versions while `held-tidy` is there. */
const gitScript = (home: string) => `#!/bin/sh
case "$*" in *"worktree prune")
  while [ -e "${home}/held-tidy" ] && grep -q '"phase":"starting"' "$HOME/update.json"; do sleep 0.1; done ;;
esac
exec /usr/bin/git "$@"
`

/** launchd for one user: it keeps a job's process id in a file and starts what the plist says. */
const LAUNCHCTL = `#!${process.execPath}
const { readFileSync, writeFileSync, openSync } = require("node:fs")
const { spawn } = require("node:child_process")
const file = process.env.HOME + "/launchd.json"
let jobs = {}
try { jobs = JSON.parse(readFileSync(file, "utf8")) } catch {}
const save = () => writeFileSync(file, JSON.stringify(jobs))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const [verb, target, path] = process.argv.slice(2)
const label = target.split("/")[2]
if (verb === "print") {
  const pid = jobs[label]
  if (pid === undefined) process.exit(113)
  console.log(alive(pid) ? "\\tstate = running\\n\\tpid = " + pid : "\\tstate = not running\\n\\tlast exit code = 1")
} else if (verb === "bootout") {
  try { process.kill(jobs[label], "SIGTERM") } catch {}
  delete jobs[label]
  save()
} else if (verb === "bootstrap") {
  const text = readFileSync(path, "utf8")
  const plain = (xml) => xml.replaceAll("&apos;", "'").replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
  const strings = (part) => [...part.matchAll(/<string>([^<]*)<\\/string>/g)].map((m) => plain(m[1]))
  const after = (key) => text.slice(text.indexOf("<key>" + key + "</key>"))
  const name = strings(after("Label"))[0]
  if (jobs[name] !== undefined) process.exit(5)
  const args = strings(after("ProgramArguments").split("</array>")[0])
  const env = { HOME: process.env.HOME }
  for (const m of after("EnvironmentVariables").split("</dict>")[0].matchAll(/<key>([^<]*)<\\/key>\\s*<string>([^<]*)</g))
    env[m[1]] = plain(m[2])
  const out = openSync(strings(after("StandardOutPath"))[0], "a")
  const child = spawn(args[0], args.slice(1), { cwd: strings(after("WorkingDirectory"))[0], env, detached: true, stdio: ["ignore", out, out] })
  child.unref()
  jobs[name] = child.pid
  save()
} else process.exit(64)
`

const freePorts = async (count: number): Promise<number[]> => {
  const servers = await Promise.all(
    Array.from(
      { length: count },
      () =>
        new Promise<ReturnType<typeof createTcp>>((resolve) => {
          const server = createTcp()
          server.listen(0, "127.0.0.1", () => resolve(server))
        })
    )
  )
  return await Promise.all(
    servers.map(
      (server) =>
        new Promise<number>((resolve) => {
          const address = server.address()
          const port =
            typeof address === "object" && address !== null ? address.port : 0
          server.close(() => resolve(port))
        })
    )
  )
}

export type Rehearsal = Awaited<ReturnType<typeof createRehearsal>>

export async function createRehearsal() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "eu-")))
  const checkout = join(home, "dev", "eido")
  const stackDir = join(home, "Library", "Application Support", "eido-dev")
  const app = join(stackDir, "app")
  const bin = join(home, "bin")
  const [web = 0, core = 0, gate = 0] = await freePorts(3)
  const env = {
    HOME: home,
    PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    GIT_CONFIG_GLOBAL: "/dev/null",
  }

  // GitHub: what it says about the tests of each commit, which all ran for the push to main.
  const checks = new Map<string, "success" | "failure">()
  const github: Server = createServer((req, res) => {
    const url = req.url ?? ""
    const known = [...checks].map(([commit, conclusion], index) => ({
      commit,
      conclusion,
      id: index + 1,
    }))
    const asked = (text: string) => url.startsWith(text)
    const runOf = known.find(({ commit }) =>
      asked(`/actions/runs?head_sha=${commit}&event=push&branch=main&`)
    )
    const jobsOf = known.find(({ id }) =>
      asked(`/actions/runs/${String(id)}/jobs?`)
    )
    const one = runOf ?? jobsOf
    const entry =
      one === undefined
        ? []
        : [
            {
              ...(runOf === undefined
                ? { name: "check", run_id: one.id }
                : {
                    id: one.id,
                    path: ".github/workflows/ci.yml",
                    event: "push",
                    head_branch: "main",
                  }),
              head_sha: one.commit,
              status: "completed",
              conclusion: one.conclusion,
            },
          ]
    res.setHeader("content-type", "application/json")
    res.end(
      JSON.stringify({
        total_count: entry.length,
        [jobsOf === undefined ? "workflow_runs" : "jobs"]: entry,
      })
    )
  })
  await new Promise<void>((resolve) =>
    github.listen(0, "127.0.0.1", () => resolve())
  )
  const address = github.address()
  const api = `http://127.0.0.1:${String(typeof address === "object" && address !== null ? address.port : 0)}`

  const write = (path: string, text: string, mode = 0o644) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
    chmodSync(path, mode)
  }
  const program = (name: string, text: string) =>
    write(join(bin, name), text, 0o755)
  program("pnpm", PNPM)
  program("launchctl", LAUNCHCTL)
  program("git", gitScript(home))
  // The real one waits for every disk of the machine the tests run on.
  program("sync", "#!/bin/sh\n")
  program("security", "#!/bin/sh\n")
  const handlers = {
    "/": { Proxy: `http://127.0.0.1:${String(web)}` },
    "/api/core": { Proxy: `http://127.0.0.1:${String(core)}` },
    "/api/gate": { Proxy: `http://127.0.0.1:${String(gate)}` },
  }
  const routes = JSON.stringify({
    TCP: { "8443": { HTTPS: true } },
    Web: { [`${RP_ID}:8443`]: { Handlers: handlers } },
  })
  const status = JSON.stringify({
    BackendState: "Running",
    Self: { DNSName: `${RP_ID}.` },
  })
  program(
    "tailscale",
    `#!/bin/sh\ncase "$*" in\n  "status --json") echo '${status}' ;;\n  *"status --json") echo '${routes}' ;;\nesac\n`
  )
  const keychain = join(home, "Library/Keychains/eido/eido.keychain-db")
  write(keychain, "", 0o600)
  const pin = (key: string) =>
    new RegExp(`^${key}: (.+)$`, "m").exec(
      readFileSync(join(REPO, "infra", "model.lock"), "utf8")
    )?.[1] ?? ""
  write(
    join(stackDir, "llama.cpp", pin("llama_cpp_build"), "llama-server"),
    `#!/bin/sh\necho "version: 1 (build ${pin("llama_cpp_build").slice(1)}, commit ${pin("llama_cpp_commit")})"\n`,
    0o755
  )
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true })
  write(
    join(stackDir, "stack.env"),
    [
      `EIDO_GATE_KEYCHAIN_PATH=${keychain}`,
      `EIDO_WEB_PORT=${String(web)}`,
      `EIDO_CORE_PORT=${String(core)}`,
      `EIDO_GATE_PHONE_PORT=${String(gate)}`,
      "",
    ].join("\n"),
    0o600
  )
  chmodSync(stackDir, 0o700)

  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      [
        "-C",
        checkout,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ],
      { env, encoding: "utf8" }
    ).trim()

  /** Changes a constant of the copied infra; it has to be there. Returns what puts it back. */
  const change = (file: string, from: string, to: string) => {
    const path = join(checkout, "infra", file)
    const text = readFileSync(path, "utf8")
    if (!text.includes(from)) throw new Error(`${file} has no ${from}`)
    writeFileSync(path, text.replaceAll(from, to))
    return () => writeFileSync(path, text)
  }

  mkdirSync(checkout, { recursive: true })
  git("init", "--quiet", "--initial-branch=main")
  cpSync(join(REPO, "infra"), join(checkout, "infra"), {
    recursive: true,
    filter: (source) =>
      !/\/(node_modules|coverage|\.turbo)(\/|$)|\.test\.ts$|test-support\.ts$/.test(
        source
      ),
  })
  change("update/source.ts", "https://github.com/mgwedd/eido.git", checkout)
  change("update/source.ts", 'protocol: "https",', 'protocol: "file",')
  change("update/checks.ts", "https://api.github.com/repos/mgwedd/eido", api)
  change(
    "stack/effects.ts",
    "const platform = platformOf(process.platform)",
    'const platform = platformOf("darwin")'
  )
  change("stack/bin.ts", "platformOf(process.platform)", 'platformOf("darwin")')
  // One line is all that a database more takes.
  change(
    "update/databases.ts",
    '\n  { name: "core",',
    '\n  { name: "third", of: "gate", dir: "EIDO_GATE_DATA_DIR", file: "eido-third.db", migrations: [] },\n  { name: "core",'
  )
  // Its script only takes the branch without a stored passphrase here, which any shell runs.
  change("stack/keychain-unlock.ts", '"/bin/zsh"', '"/bin/bash"')
  change("stack/config.ts", "readyTimeoutMs: 30_000", "readyTimeoutMs: 8_000")
  change("update/trial.ts", "MIGRATE_MS = 10 * 60_000", "MIGRATE_MS = 8_000")
  write(join(checkout, ".gitignore"), "node_modules\n.next\n.next-*\n.env*\n")
  write(
    join(checkout, "package.json"),
    JSON.stringify({ private: true, type: "module", engines: { node: ">=24" } })
  )
  write(join(checkout, "packages", "database.ts"), DATABASE)
  for (const name of ["gate", "core"])
    write(join(checkout, "packages", name, "src", "ts-hooks.ts"), "export {}\n")
  write(join(checkout, "apps", "web", "next.txt"), WEB)
  write(
    join(checkout, "apps", "web", "package.json"),
    JSON.stringify({ dependencies: { next: "0.0.0" } })
  )

  /** Commits a version of the small eido to the checkout's main; its commit. */
  const commit = (
    behaviour: Behaviour,
    subject: string,
    news?: string
  ): string => {
    write(
      join(checkout, "packages", "gate", "src", "main.ts"),
      gateSource(behaviour)
    )
    write(
      join(checkout, "packages", "core", "src", "main.ts"),
      coreSource(behaviour)
    )
    // Where the update looks for a new migration.
    write(
      join(checkout, "packages", "gate", "src", "internal", "control-db.ts"),
      `export const SCHEMA = ${String(behaviour.schema)}\n`
    )
    if (news !== undefined)
      write(
        join(checkout, "whats-new", `${news}.json`),
        JSON.stringify({ title: news, text: "In plain words.", kind: "new" })
      )
    git("add", "--all")
    git("commit", "--quiet", "--allow-empty", "--message", subject)
    return git("rev-parse", "HEAD")
  }

  const run = (args: readonly string[], timeout = 60_000) => {
    const [command = "", ...rest] = args
    const done = spawnSync(command, rest, {
      cwd: checkout,
      env,
      encoding: "utf8",
      timeout,
    })
    return { code: done.status, text: `${done.stdout}${done.stderr}` }
  }
  const stackArgs = (...args: string[]) => [
    process.execPath,
    "--disable-warning=ExperimentalWarning",
    join(checkout, "infra", "stack", "bin.ts"),
    ...args,
  ]

  const databases = {
    gate: join(stackDir, "gate", "eido-control.db"),
    core: join(stackDir, "core", "eido-data.db"),
    third: join(stackDir, "gate", "eido-third.db"),
  }
  const query = (name: keyof typeof databases, sql: string): unknown => {
    const db = new DatabaseSync(databases[name], { readOnly: true })
    try {
      const row = db.prepare(sql).get()
      return row === undefined ? undefined : Object.values(row)[0]
    } finally {
      db.close()
    }
  }

  const log = (name = "update.log") => {
    const path = join(home, "Library", "Logs", "eido-dev", name)
    return existsSync(path) ? readFileSync(path, "utf8") : ""
  }

  /** Processes that name this Mac's home on their command line or work in it. */
  const processes = (): number[] =>
    readdirSync("/proc")
      .filter((name) => /^\d+$/.test(name))
      .map(Number)
      .filter((pid) => {
        try {
          return (
            pid !== process.pid &&
            (readFileSync(`/proc/${String(pid)}/cmdline`, "utf8").includes(
              home
            ) ||
              readlinkSync(`/proc/${String(pid)}/cwd`).startsWith(home))
          )
        } catch {
          return false
        }
      })
  const commandLine = (pid: number): string => {
    try {
      return readFileSync(`/proc/${String(pid)}/cmdline`, "utf8")
    } catch {
      return ""
    }
  }

  return {
    home,
    checkout,
    app,
    stackDir,
    git,
    commit,
    checks,
    run,
    log,
    query,
    commandLine,
    processes,
    /** `node infra/stack/bin.ts <args>` in the checkout. */
    stack: (...args: string[]) => run(stackArgs(...args)),
    startStack: (...args: string[]) => {
      const [command = "", ...rest] = stackArgs(...args)
      return spawn(command, rest, { cwd: checkout, env, stdio: "ignore" })
    },
    current: () =>
      existsSync(join(app, "current"))
        ? readlinkSync(join(app, "current")).replace("versions/", "")
        : undefined,
    versions: () => readdirSync(join(app, "versions")).sort(),
    /** What is left of an update: its journal and its copies of the databases. */
    leftovers: () => [
      ...readdirSync(join(app, "backup")),
      ...(existsSync(join(app, "update.json")) ? ["update.json"] : []),
    ],
    hasDatabase: (name: keyof typeof databases) => existsSync(databases[name]),
    /** Whether the version that `current` names has all that a start needs. */
    startable: () =>
      existsSync(join(app, "current", "apps", "web", ".next-live")) &&
      existsSync(join(app, "current", "infra", "stack", "bin.ts")),
    /** Damages the settings as a typing error does; returns what puts them right. */
    breakSettings: () => {
      const path = join(stackDir, "stack.env")
      const text = readFileSync(path, "utf8")
      writeFileSync(path, `${text}EIDO_ASSISTANT_SURFACES='status\n`)
      return () => writeFileSync(path, text)
    },
    webEnv: (text: string) =>
      write(join(stackDir, "web.env.local"), text, 0o600),
    /** Whether launchd has the login agent's job. */
    agentLoaded: () =>
      readFileSync(join(home, "launchd.json"), "utf8").includes(
        "com.eido.stack"
      ),
    change,
    /** The registry has no packages for a commit, until it is called without one. */
    holdPackages: (commit = "") =>
      write(join(home, "held-back-packages"), commit),
    /** A folder of the version that `current` names is gone, as after a clean-up of the disk. */
    lose: (path: string) =>
      rmSync(join(app, "current", path), { recursive: true }),
    /** How long the checks before a start take, which ask Tailscale. */
    slowTailscale: (seconds: number) => {
      const path = join(bin, "tailscale")
      const text = readFileSync(path, "utf8").replace(/^sleep .*\n/m, "")
      // After its first line, which says what runs it.
      write(path, text.replace(/^.*\n/, `$&sleep ${String(seconds)}\n`), 0o755)
    },
    /** The phase the journal of an update is in. */
    phase: (): string | undefined => {
      const path = join(app, "update.json")
      return existsSync(path)
        ? /"phase":"([a-z-]+)"/.exec(readFileSync(path, "utf8"))?.[1]
        : undefined
    },
    /** Has the packages or the build of a commit, or the tidying after an update, wait until it is let go. */
    hold: (what: "install" | "build" | "tidy", commit = "") =>
      write(join(home, `held-${what}`), commit),
    letGo: () => {
      for (const what of ["install", "build", "tidy"])
        rmSync(join(home, `held-${what}`), { force: true })
    },
    plist: () =>
      readFileSync(
        join(home, "Library", "LaunchAgents", "com.eido.stack.plist"),
        "utf8"
      ),
    /** The commit whose build the web app serves; undefined when it does not answer. */
    served: (): Promise<string | undefined> =>
      new Promise((resolve) => {
        // On a connection of its own: one that is kept open belongs to the web app before.
        const call = request(
          { port: web, path: "/healthz", agent: false, timeout: 5_000 },
          (response) => {
            let text = ""
            response.setEncoding("utf8")
            response.on("data", (chunk: string) => {
              text += chunk
            })
            response.on("end", () => resolve(text.trim()))
          }
        )
        call.on("timeout", () => call.destroy())
        call.on("error", () => resolve(undefined))
        call.end()
      }),
    /** Puts the owner's key where the gate keeps it. */
    enrol: (device: Device) => {
      const db = new DatabaseSync(databases.gate, { timeout: 5_000 })
      try {
        db.prepare(
          "INSERT INTO credentials VALUES (?, ?, 'passkey', NULL)"
        ).run(CREDENTIAL_ID, device.publicKey)
      } finally {
        db.close()
      }
    },
    /** Asks the supervisor that launchd runs. */
    ask: (
      method: "GET" | "POST",
      path: string,
      body?: unknown
    ): Promise<{ status: number; body: unknown }> =>
      new Promise((resolve, reject) => {
        const call = request(
          {
            socketPath: join(stackDir, "run", "supervisor", "supervisor.sock"),
            method,
            path,
            timeout: 5_000,
          },
          (response) => {
            let text = ""
            response.setEncoding("utf8")
            response.on("data", (chunk: string) => {
              text += chunk
            })
            response.on("end", () =>
              resolve({
                status: response.statusCode ?? 0,
                body: JSON.parse(text) as unknown,
              })
            )
          }
        )
        call.on("error", reject)
        call.end(body === undefined ? undefined : JSON.stringify(body))
      }),
    /** Every process of this Mac dies at once, as in a power cut. */
    powerCut: () => {
      for (let tries = 0; tries < 20; tries++) {
        const left = processes()
        if (left.length === 0) return
        for (const pid of left)
          try {
            process.kill(pid, "SIGKILL")
          } catch {
            // It went with another.
          }
        // A process that was killed is still listed until the kernel has cleared it away.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
      }
      throw new Error("something of the rehearsal does not die")
    },
    /** launchd starts the supervisor again, as it does when it ends. */
    restartSupervisor: () => {
      const target = `gui/${String(process.getuid?.())}`
      const plist = join(
        home,
        "Library",
        "LaunchAgents",
        "com.eido.stack.plist"
      )
      const launchctl = join(bin, "launchctl")
      run([launchctl, "bootout", `${target}/com.eido.stack`])
      run([launchctl, "bootstrap", target, plist])
    },
    /** The Mac is on again and the owner logs in: launchd loads the agent. */
    logIn: () => {
      rmSync(join(home, "launchd.json"), { force: true })
      run([
        join(bin, "launchctl"),
        "bootstrap",
        `gui/${String(process.getuid?.())}`,
        join(home, "Library", "LaunchAgents", "com.eido.stack.plist"),
      ])
    },
    remove: () => {
      github.close()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

/** Waits until `done` holds; what it waited for is in the error. */
export async function until(
  what: string | (() => string),
  limitMs: number,
  done: () => boolean | Promise<boolean>
): Promise<void> {
  const deadline = Date.now() + limitMs
  while (!(await done())) {
    if (Date.now() > deadline)
      throw new Error(
        `${typeof what === "string" ? what : what()} did not happen`
      )
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}
