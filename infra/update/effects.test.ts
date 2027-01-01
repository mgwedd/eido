import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { env as shell } from "node:process"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { agentEnv, agentLayout, buildAgentPlist } from "../stack/agent.ts"
import type { Deps } from "../stack/cli.ts"
import { ok, world } from "../stack/test-support.ts"
import { MAX_ANSWER_BYTES } from "./checks.ts"
import {
  askCheckpoint,
  askGitHub,
  buildEnv,
  checkoutOf,
  cleanVersions,
  forgetCopies,
  realMac,
  runningVersion,
  VERSION_BYTES,
} from "./effects.ts"
import { makeApp, pointCurrent } from "./files.ts"
import { EMPTY_HISTORY } from "./history.ts"
import { appLayout, versionDir, type AppLayout } from "./layout.ts"
import { ID, NEW, OLD } from "./test-support.ts"
import type { Journal } from "./journal.ts"

const uid = process.getuid?.() ?? -1
let dir: string
let layout: AppLayout
beforeEach(() => {
  // A program names its directory without links, and the Mac's temporary one is behind one.
  dir = realpathSync(mkdtempSync(join(tmpdir(), "eido-effects-")))
  layout = appLayout(join(dir, "stack"), join(dir, "logs"))
  makeApp(layout)
})
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

describe("asking GitHub", () => {
  it("sends nothing but the question, and follows no other address", async () => {
    const asked: RequestInit[] = []
    vi.stubGlobal("fetch", (_: string, init: RequestInit) => {
      asked.push(init)
      return Promise.resolve(new Response("{}", { status: 403 }))
    })
    expect(await askGitHub("https://x.invalid")).toEqual({
      status: 403,
      body: "{}",
    })
    expect(asked[0]).toMatchObject({
      redirect: "error",
      headers: { accept: "application/vnd.github+json", "user-agent": "eido" },
    })
    expect(asked[0]).not.toHaveProperty("body")
  })

  it("has no answer without a network, and refuses one without an end", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")))
    expect(await askGitHub("https://x.invalid")).toBeUndefined()
    const part = new Uint8Array(1024 * 1024)
    let sent = 0
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            pull(controller) {
              sent += part.byteLength
              controller.enqueue(part)
            },
          })
        )
      )
    )
    await expect(askGitHub("https://x.invalid")).rejects.toThrow("too large")
    expect(sent).toBeLessThan(MAX_ANSWER_BYTES * 2)
  })
})

it("builds with none of eido's settings or tokens, and nothing that reports", () => {
  expect(
    buildEnv({
      PATH: "/bin",
      HOME: "/h",
      HTTPS_PROXY: "http://proxy.invalid",
      EIDO_STACK_DIR: "/s",
      GITHUB_TOKEN: "x",
      npm_config_registry: "https://other.invalid",
      LANG: "",
    })
  ).toEqual({
    PATH: "/bin",
    HOME: "/h",
    HTTPS_PROXY: "http://proxy.invalid",
    CI: "1",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    DO_NOT_TRACK: "1",
    NEXT_TELEMETRY_DISABLED: "1",
    TURBO_TELEMETRY_DISABLED: "1",
  })
})

const posix = describe.skipIf(process.platform === "win32")

posix("the versions on the disk", () => {
  const addVersion = (commit: string) =>
    mkdirSync(join(layout.versions, commit), { recursive: true })
  const clean = (now: number) =>
    cleanVersions(
      layout,
      uid,
      { ...EMPTY_HISTORY, kept: [{ commit: OLD, backup: ID, at: 0 }] },
      now,
      () => Promise.resolve()
    )

  it("keeps what runs and the one before for a week, a copy only where it is named, and removes the rest", async () => {
    const other = "c".repeat(40)
    for (const commit of [OLD, NEW, other]) addVersion(commit)
    mkdirSync(join(layout.versions, "not-a-version"))
    pointCurrent(layout, NEW)
    for (const id of [ID, "1".repeat(32)]) mkdirSync(join(layout.backup, id))
    expect(await clean(1)).toBe(true)
    expect(readdirSync(layout.versions).sort()).toEqual([
      OLD,
      NEW,
      "not-a-version",
    ])
    expect(readdirSync(layout.backup)).toEqual([ID])
    expect(await clean(1)).toBe(false)
    expect(await clean(8 * 24 * 60 * 60_000)).toBe(true)
    expect(readdirSync(layout.versions).sort()).toEqual([NEW, "not-a-version"])
    expect(readdirSync(layout.backup)).toEqual([])
  })

  it("keeps no copy of the databases beside a version that is only kept to go back to", () => {
    addVersion(OLD)
    addVersion(NEW)
    pointCurrent(layout, NEW)
    mkdirSync(join(layout.backup, ID))
    writeFileSync(join(layout.backup, ID, "gate.db"), "a copy")
    const history = { ...EMPTY_HISTORY, kept: [{ commit: OLD, at: 0 }] }
    expect(forgetCopies(layout, history, 1)).toBe(true)
    expect(readdirSync(layout.backup)).toEqual([])
    expect(forgetCopies(layout, history, 1)).toBe(false)
    expect(readdirSync(layout.versions).sort()).toEqual([OLD, NEW])
  })

  it("keeps no saved text and no list of hidden people, also where the other copies of a stuck update stay", () => {
    addVersion(NEW)
    pointCurrent(layout, NEW)
    mkdirSync(join(layout.backup, ID))
    for (const name of ["gate", "clean", "stand-ins", "core"])
      writeFileSync(join(layout.backup, ID, `${name}.db`), "a copy")
    const history = {
      ...EMPTY_HISTORY,
      kept: [{ commit: OLD, backup: ID, at: 0 }],
    }
    expect(forgetCopies(layout, history, 1)).toBe(true)
    expect(readdirSync(join(layout.backup, ID)).sort()).toEqual([
      "core.db",
      "gate.db",
    ])
    expect(forgetCopies(layout, history, 1)).toBe(false)
  })

  it("has nothing to remove before the first update", async () => {
    rmSync(layout.app, { recursive: true })
    expect(await clean(1)).toBe(false)
  })

  it("knows what runs: the installed version, else what the stack wrote down", () => {
    const run = join(dir, "run")
    expect(runningVersion(layout, uid, run)).toBeUndefined()
    mkdirSync(run)
    writeFileSync(join(run, "running-commit"), "main\n")
    expect(runningVersion(layout, uid, run)).toBeUndefined()
    writeFileSync(join(run, "running-commit"), `${OLD}\n`)
    expect(runningVersion(layout, uid, run)).toBe(OLD)
    addVersion(NEW)
    pointCurrent(layout, NEW)
    expect(runningVersion(layout, uid, run)).toBe(NEW)
    expect(checkoutOf(versionDir(layout, NEW))).toBeUndefined()
    expect(checkoutOf("/dev/eido")).toBe("/dev/eido")
  })
})

posix("the gate's checkpoint", () => {
  it.each<[string, boolean | undefined]>([
    ['{"enforced":true,"denied":null}', true],
    ['{"enforced":false}', true],
    ['{"enforced":true,"denied":"keychain_locked"}', true],
    ['{"enforced":true,"denied":"control_state_mismatch"}', false],
    ['{"enforced":"yes"}', undefined],
    ["{", undefined],
  ])("answers %s: %s", async (body, expected) => {
    const path = join(dir, "control.sock")
    const server = createServer((req, res) =>
      res.end(req.url === "/audit/control" ? body : "")
    )
    await new Promise<void>((resolve) => server.listen(path, resolve))
    try {
      expect(await askCheckpoint(path)).toBe(expected)
    } finally {
      server.close()
    }
  })

  it("does not answer when there is no gate", async () => {
    expect(await askCheckpoint(join(dir, "none"))).toBeUndefined()
  })
})

const LOCK = (build: string) => `llama_cpp_build: ${build}\n`

posix("this Mac", () => {
  let checkout: string
  let first: string
  let second: string
  const git = (...args: string[]) =>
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
      { encoding: "utf8" }
    ).trim()
  const put = (path: string, text: string) => {
    mkdirSync(join(checkout, path, ".."), { recursive: true })
    writeFileSync(join(checkout, path), text)
  }
  const commit = () => {
    git("add", "--all")
    git("commit", "--quiet", "--message", "x")
    return git("rev-parse", "HEAD")
  }
  beforeEach(() => {
    checkout = join(dir, "dev")
    mkdirSync(checkout)
    git("init", "--quiet", "--initial-branch=main")
    put("infra/update/run.ts", "")
    put(".gitignore", "node_modules\n.env*\n.next*\n")
    put("infra/stack/bin.ts", "")
    put("apps/web/package.json", '{"dependencies":{"next":"1.0.0"}}')
    put("infra/model.lock", LOCK("b1"))
    first = commit()
    put("infra/model.lock", LOCK("b2"))
    second = commit()
    // Every program an update runs, as scripts that write down how they were called.
    const bin = join(dir, "bin")
    mkdirSync(bin)
    const script = (name: string, text: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${text}`)
      chmodSync(join(bin, name), 0o755)
    }
    script(
      "pnpm",
      `echo "pnpm $* in $PWD, $CI $EIDO_X" >> '${dir}/calls'
if [ "$1" = install ]; then mkdir -p node_modules apps/web/node_modules/next; else mkdir -p apps/web/.next; fi
[ ! -e '${dir}/full' ] || { echo ENOSPC >&2; exit 1; }
`
    )
    script(
      "node",
      `shift; echo "node $* $EIDO_X" >> '${dir}/calls'; cat '${dir}/says' 2>/dev/null; exit $(cat '${dir}/code' 2>/dev/null || echo 0)\n`
    )
  })

  function mac(
    options: Parameters<typeof world>[0] = {},
    change: Partial<Deps> = {}
  ) {
    const w = world(options)
    const execs: string[] = []
    const stack: Deps = {
      ...w.deps,
      env: {
        ...w.deps.env,
        PATH: `${join(dir, "bin")}:${shell["PATH"] ?? ""}`,
        HOME: dir,
        EIDO_X: "a setting",
      },
      nodePath: join(dir, "bin", "node"),
      repoRoot: checkout,
      exec: (command, args) => {
        execs.push([command, ...args].join(" "))
        return command === "sync"
          ? Promise.resolve(ok())
          : w.deps.exec(command, args)
      },
      ...change,
    }
    vi.stubEnv("EIDO_X", "a setting")
    return {
      w,
      execs,
      mac: realMac({
        stack,
        layout,
        uid,
        signal: new AbortController().signal,
      }),
    }
  }
  afterEach(() => {
    vi.unstubAllEnvs()
  })
  const calls = () => {
    const path = join(dir, "calls")
    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : []
  }
  const journal = (change: Partial<Journal> = {}): Journal => ({
    format: 1,
    id: ID,
    kind: "terminal",
    from: first,
    commit: second,
    checkout,
    startedAt: 0,
    phase: "getting",
    news: [],
    ...change,
  })

  it("makes a version from the checkout, and knows when it is whole", async () => {
    const { mac: m } = mac()
    writeFileSync(join(checkout, "apps/web/.env.local"), "A=1")
    expect(await m.withdrawn(journal())).toBeUndefined()
    expect(await m.fetch(journal())).toBe(true)
    expect(readFileSync(layout.webEnv, "utf8")).toBe("A=1")
    expect(await m.updatable(second)).toBe(true)
    expect(await m.built(second)).toBe(false)
    await m.add(second)
    const version = versionDir(layout, second)
    expect(readlinkSync(join(version, "apps/web/.env.local"))).toBe(
      layout.webEnv
    )
    await m.build(second)
    expect(calls()).toEqual([
      `pnpm install --frozen-lockfile in ${version}, 1 `,
      `pnpm turbo run build in ${version}, 1`,
    ])
    expect(existsSync(join(version, "apps/web/.next-live"))).toBe(true)
    expect(await m.built(second)).toBe(true)
    // Other web settings since: a new one is built with them, but this one can still be gone back to.
    writeFileSync(layout.webEnv, "A=2")
    expect(await m.built(second)).toBe(false)
    expect(m.whole(second)).toBe(true)
    // What a program that frees room on the disk may take away: it cannot start again without.
    for (const part of ["node_modules", ".next-live"]) {
      const at = join(version, "apps/web", part)
      renameSync(at, `${at}-away`)
      expect(m.whole(second)).toBe(false)
      expect(m.startable(second)).toBe(false)
      renameSync(`${at}-away`, at)
      expect(m.startable(second)).toBe(true)
    }
    writeFileSync(layout.webEnv, "A=1")
    // The version that runs is never made again: that would begin with removing it.
    pointCurrent(layout, second)
    await expect(m.add(second)).rejects.toThrow("never made again")
    expect(existsSync(join(version, "apps/web/.next-live"))).toBe(true)
    pointCurrent(layout, undefined)
    // Somebody changed a file in it: it is not the approved commit any more.
    writeFileSync(join(version, "infra/update/run.ts"), "evil")
    expect(await m.built(second)).toBe(false)
    await m.removeVersion(second)
    expect(m.whole(second)).toBe(false)
    expect(existsSync(version)).toBe(false)
  })

  it("takes an approved commit from GitHub's mirror only", async () => {
    const { mac: m } = mac()
    expect(await m.fetch(journal({ kind: "app" }))).toBe(false)
    const installed = journal({ kind: "app" })
    delete installed.checkout
    expect(await m.fetch(installed)).toBe(false)
    await m.fetch(journal())
    expect(await m.fetch(installed)).toBe(true)
  })

  it("installs the pinned model server where one is installed, and says when the disk is full", async () => {
    const { mac: m, w } = mac()
    await m.fetch(journal())
    await m.add(second)
    const servers =
      process.platform === "darwin"
        ? join(w.deps.home, "Library/Application Support/eido-dev/llama.cpp")
        : join(dir, "data", "eido-dev", "llama.cpp")
    if (process.platform === "linux") {
      mkdirSync(servers, { recursive: true })
      const { mac: linux } = mac(
        {},
        {
          env: {
            PATH: `${join(dir, "bin")}:${shell["PATH"] ?? ""}`,
            XDG_DATA_HOME: join(dir, "data"),
          },
        }
      )
      await linux.build(second)
      expect(calls().at(-1)).toContain("llama/bin.ts fetch --build-only")
    }
    writeFileSync(join(dir, "full"), "")
    await expect(m.build(second)).rejects.toMatchObject({ why: "disk_full" })
  })

  it("runs the new version's own checks, trial and start", async () => {
    const { mac: m } = mac({ uid: undefined })
    const bin = join(versionDir(layout, second), "infra/stack/bin.ts")
    await m.fetch(journal())
    await m.add(second)
    writeFileSync(join(dir, "says"), 'databases: {"third":"/g/third.db"}\n')
    expect(await m.checkStart(second)).toEqual({
      databases: { third: "/g/third.db" },
    })
    expect(await m.trial(second)).toBeUndefined()
    await m.startStack(second)
    expect(calls()).toEqual([
      `node ${bin} trial --check a setting`,
      `node ${bin} trial a setting`,
      `node ${bin} boot a setting`,
    ])
    writeFileSync(join(dir, "code"), "1")
    expect((await m.checkStart(second)).problem).toContain(
      "checks before a start failed"
    )
    for (const why of [
      "database_failed",
      "did_not_answer",
      "did_not_start",
    ] as const) {
      writeFileSync(join(dir, "says"), `a line\ntrial: ${why}\n`)
      expect(await m.trial(second)).toBe(why)
    }
    writeFileSync(join(dir, "says"), "it broke")
    expect(await m.trial(second)).toBe("did_not_start")
    await expect(m.startStack(second)).rejects.toMatchObject({
      why: "did_not_start",
    })
  })

  const plistPath = agentLayout("/home/u").plistPath
  const plistOf = (root: string) =>
    buildAgentPlist({
      home: "/home/u",
      node: join(dir, "bin", "node"),
      repoRoot: root,
      env: agentEnv({ PATH: `${join(dir, "bin")}:${shell["PATH"] ?? ""}` }),
    })

  it("points the login agent at code that knows of updates while one runs, then at current", async () => {
    const { mac: m, w } = mac({ agentLoaded: true })
    w.files.set(plistPath, plistOf("/another/checkout"))
    await m.unloadAgent()
    expect(w.agentLoaded()).toBe(false)
    // Nothing is installed yet, so at a login the checkout this runs from goes on.
    expect(w.files.get(plistPath)).toBe(plistOf(checkout))
    // A version from before updates is no better.
    mkdirSync(join(layout.versions, OLD))
    pointCurrent(layout, OLD)
    await m.unloadAgent()
    expect(w.files.get(plistPath)).toBe(plistOf(checkout))
    mkdirSync(join(layout.versions, OLD, "infra/update"), { recursive: true })
    writeFileSync(join(layout.versions, OLD, "infra/update/run.ts"), "")
    await m.loadAgent()
    expect(w.agentLoaded()).toBe(true)
    expect(w.files.get(plistPath)).toBe(plistOf(layout.current))
    await m.startStack(OLD)
    expect(w.files.get(plistPath)).toBe(plistOf(layout.current))
    expect(calls()).toEqual([])
  })

  it("starts eido itself when launchd refuses the agent, and has none to unload elsewhere", async () => {
    const { mac: m, w } = mac({ launchctlFails: "bootstrap" })
    w.files.set(plistPath, plistOf(checkout))
    mkdirSync(join(layout.versions, OLD))
    pointCurrent(layout, OLD)
    await m.startStack(OLD)
    expect(calls()[0]).toContain("boot")
    const { mac: other, execs } = mac({}, { platform: "linux" })
    await other.unloadAgent()
    await other.loadAgent()
    expect(execs).toEqual([])
  })

  it("answers only for the version that was started, and with a checkpoint that holds", async () => {
    const control = join(dir, "control.sock")
    let denied: string | null = null
    const server = createServer((_, res) =>
      res.end(JSON.stringify({ enforced: true, denied }))
    )
    await new Promise<void>((resolve) => server.listen(control, resolve))
    try {
      const up = { gate: true, status: 200 }
      const { mac: m, w } = mac(
        { env: { EIDO_GATE_CONTROL_SOCKET: control } },
        {
          fetch: () =>
            up.gate
              ? Promise.resolve(new Response(null, { status: up.status }))
              : Promise.reject(new Error("refused")),
        }
      )
      const commitFile =
        "/home/u/Library/Application Support/eido-dev/run/running-commit"
      expect(await m.answers(second, true)).toBe(false)
      w.files.set(commitFile, `${first}\n`)
      expect(await m.answers(second, true)).toBe(false)
      expect(await m.answers(first, true)).toBe(true)
      denied = "control_state_mismatch"
      expect(await m.answers(first, true)).toBe(false)
      expect(await m.answers(first, false)).toBe(true)
      up.status = 503
      expect(await m.answers(first, false)).toBe(false)
      up.gate = false
      expect(await m.answers(first, false)).toBe(false)
    } finally {
      server.close()
    }
  })

  it("notices a part of the new version that died, however that shows", async () => {
    const { mac: m, w } = mac({ agentLoaded: true })
    const run = "/home/u/Library/Application Support/eido-dev/run"
    w.files.set(plistPath, plistOf(checkout))
    mkdirSync(join(layout.versions, OLD))
    pointCurrent(layout, OLD)
    // Left over from the trial or from an earlier start.
    w.files.set(`${run}/start-failed`, "gate exited with code 1 before\n")
    await m.startStack(OLD)
    expect(await m.died()).toBeUndefined()
    w.files.set(`${run}/start-failed`, "web did not answer within 30 s\n")
    expect(await m.died()).toBeUndefined()
    w.files.set(`${run}/start-failed`, "gate exited with code 1 before\n")
    expect(await m.died()).toContain("gate exited with code 1")
    w.files.delete(`${run}/start-failed`)
    w.files.set(
      `${run}/core.pid`,
      JSON.stringify({ name: "core", pid: 4242, marker: "x", mode: "prod" })
    )
    expect(await m.died()).toBe("core")
    expect(await m.stoppedByOwner()).toBe(false)
  })

  it("loads the login agent also when its plist cannot be written, and leaves one that is loaded", async () => {
    const { mac: m, w } = mac({ agentLoaded: false })
    w.files.set(plistPath, plistOf("/another/checkout"))
    w.deps.files.replace = () => {
      throw Object.assign(new Error("full"), { code: "ENOSPC" })
    }
    await m.loadAgent()
    expect(w.agentLoaded()).toBe(true)
    expect(w.files.get(plistPath)).toBe(plistOf("/another/checkout"))
    const before = w.launchctlCalls.length
    await m.loadAgent()
    expect(w.launchctlCalls.slice(before).join()).not.toContain("boot")
  })

  const agent = (label: string, entry: string, root: string) =>
    `<string>${label}</string><string>${root}/${entry}</string><string>${root}/infra/model.lock</string><string>/h/llama.cpp/b1/llama-server</string>`
  const LLAMA = "/home/u/Library/LaunchAgents/com.eido.llama-server.plist"
  const SMALL = "/home/u/Library/LaunchAgents/com.eido.llama-server-small.plist"
  const BACKUP = "/home/u/Library/LaunchAgents/com.eido.backup.plist"

  it("moves the other agents to current, and restarts the model only when it changed", async () => {
    const running = new Map([
      ["com.eido.llama-server", "running"],
      ["com.eido.llama-server-small", "running"],
      ["com.eido.backup", "not running"],
    ])
    const launchctl: string[] = []
    let refusals = 0
    const set = () =>
      mac(
        {},
        {
          exec: (_, args) => {
            launchctl.push(args.join(" "))
            const state = running.get(args[1]?.split("/")[2] ?? "")
            if (args[0] === "print")
              return Promise.resolve(
                state === undefined
                  ? { code: 113, stdout: "", stderr: "" }
                  : ok(`\tstate = ${state}\n`)
              )
            return Promise.resolve(
              args[0] === "bootstrap" && refusals-- > 0
                ? { code: 5, stdout: "", stderr: "" }
                : ok()
            )
          },
        }
      )
    const { mac: m, w } = set()
    await m.fetch(journal())
    w.files.set(LLAMA, agent("llama", "infra/llama/bin.ts", checkout))
    w.files.set(SMALL, agent("small", "infra/llama/bin.ts", checkout))
    w.files.set(BACKUP, agent("backup", "infra/backup/bin.ts", checkout))
    refusals = 1
    await m.repointAgents(journal())
    expect(w.files.get(LLAMA)).toBe(
      agent("llama", "infra/llama/bin.ts", layout.current).replace(
        "/b1/",
        "/b2/"
      )
    )
    expect(w.files.get(SMALL)).toBe(
      agent("small", "infra/llama/bin.ts", layout.current).replace(
        "/b1/",
        "/b2/"
      )
    )
    expect(w.files.get(BACKUP)).toBe(
      agent("backup", "infra/backup/bin.ts", layout.current)
    )
    expect(launchctl.filter((line) => !line.startsWith("print"))).toEqual([
      "bootout gui/501/com.eido.backup",
      `bootstrap gui/501 ${BACKUP}`,
      `bootstrap gui/501 ${BACKUP}`,
      "bootout gui/501/com.eido.llama-server",
      `bootstrap gui/501 ${LLAMA}`,
      "bootout gui/501/com.eido.llama-server-small",
      `bootstrap gui/501 ${SMALL}`,
    ])

    // Nothing of the model's changed and all is in place: nothing restarts.
    launchctl.length = 0
    await m.repointAgents(journal({ from: second }))
    expect(launchctl.every((line) => line.startsWith("print"))).toBe(true)

    // A backup that runs now is left to end, and launchd may take nothing back.
    running.set("com.eido.backup", "running")
    w.files.set(BACKUP, agent("backup", "infra/backup/bin.ts", checkout))
    refusals = 99
    launchctl.length = 0
    await m.repointAgents(journal())
    expect(launchctl).not.toContain("bootout gui/501/com.eido.backup")
    expect(w.out.join("\n")).toContain("did not take com.eido.llama-server")
  })

  it("does nothing about agents that are not installed", async () => {
    const { mac: m, w } = mac()
    await m.fetch(journal())
    const first = journal()
    delete first.from
    await m.repointAgents(first)
    expect(w.launchctlCalls).toEqual([])
    const { mac: other } = mac({}, { platform: "linux" })
    await other.repointAgents(journal())
  })

  it("is the lock, the journal and the disk of this Mac", async () => {
    let free: number | undefined = VERSION_BYTES
    const { mac: m, w } = mac(
      {},
      {
        freeBytes: () => free,
        env: {
          EIDO_GATE_DATA_DIR: join(dir, "gate"),
          EIDO_DATA_DIR: join(dir, "core"),
        },
      }
    )
    const release = m.lock()
    expect(release).toBeDefined()
    m.journal.write(journal())
    expect(m.journal.read()).toContain(second)
    m.journal.remove()
    expect(m.journal.read()).toBeUndefined()
    m.history.write(EMPTY_HISTORY)
    expect(m.history.read()).toContain('"format":1')
    expect(m.diskFull()).toBe(false)
    free--
    expect(m.diskFull()).toBe(true)
    free = undefined
    expect(m.diskFull()).toBe(false)
    mkdirSync(join(layout.versions, OLD))
    m.setCurrent(OLD)
    expect(m.current()).toBe(OLD)
    await m.clean(EMPTY_HISTORY)
    expect(m.current()).toBe(OLD)
    await m.stopStack([])
    expect(await m.portsInUse()).toEqual([])
    const { gate = "", core = "" } = m.databases()
    // The databases come on top of a version: a copy, and what a migration writes.
    free = VERSION_BYTES + 3 * 500
    mkdirSync(dirname(core), { recursive: true })
    writeFileSync(core, "x".repeat(500))
    expect(m.diskFull()).toBe(false)
    writeFileSync(core, "x".repeat(501))
    expect(m.diskFull()).toBe(true)
    rmSync(core)
    expect(m.databaseState(gate)).toEqual({
      path: gate,
      there: false,
      schema: "0",
    })
    m.saveDatabase(core, ID, "core")
    expect(await m.stoppedByOwner()).toBe(true)
    m.keepAwake()
    expect(w.launchctlCalls).toEqual([])
    release?.()
    rmSync(layout.app, { recursive: true })
    symlinkSync(dir, layout.app)
    expect(() => m.lock()).toThrow("is a link")
  })
})
