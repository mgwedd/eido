import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { env as shell } from "node:process"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createCommand } from "./command.ts"
import { realSource } from "./effects.ts"
import { makeApp } from "./files.ts"
import { appLayout, versionDir, type AppLayout } from "./layout.ts"
import { createSource, PROJECT_REMOTE, gitCommand, type Run } from "./source.ts"

let dir: string
let origin: string
let layout: AppLayout
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-source-"))
  origin = join(dir, "origin")
  layout = appLayout(join(dir, "stack"), dir)
  makeApp(layout)
  mkdirSync(origin)
  git("init", "--quiet", "--initial-branch=main")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const git = (...args: string[]): string =>
  execFileSync(
    "git",
    [
      "-C",
      origin,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      ...args,
    ],
    { encoding: "utf8", env: { PATH: shell["PATH"], HOME: dir } }
  ).trim()
const commit = (file: string, text: string, subject = `add ${file}`) => {
  mkdirSync(join(origin, file, ".."), { recursive: true })
  writeFileSync(join(origin, file), text)
  git("add", "--all")
  git("commit", "--quiet", "--message", subject)
  return git("rev-parse", "HEAD")
}
const source = (remote = origin) =>
  createSource({
    run: createCommand(),
    layout,
    path: shell["PATH"] ?? "",
    remote: { url: remote, protocol: "file" },
    removeTree: (path) => rmSync(path, { recursive: true, force: true }),
    clearStaleLocks: () => undefined,
  })

describe("how git is run", () => {
  it("fetches from eido's own address and nowhere else, with nothing of the owner's", async () => {
    const calls: { args: readonly string[]; env: Record<string, string> }[] = []
    const run: Run = (command, args, options) => {
      expect(command).toBe("git")
      calls.push({ args, env: { ...options.env } })
      return Promise.resolve({ code: 0, stdout: "", stderr: "" })
    }
    await createSource({
      run,
      layout,
      path: "/bin",
      removeTree: () => undefined,
      clearStaleLocks: () => undefined,
    }).fetchMain()
    const fetched = calls.find(({ args }) => args.includes("fetch"))
    expect(fetched?.args.slice(-2)).toEqual([
      "https://github.com/mgwedd/eido.git",
      "+refs/heads/main:refs/eido/main",
    ])
    expect(PROJECT_REMOTE.protocol).toBe("https")
    expect(fetched?.env).toEqual({
      PATH: "/bin",
      HOME: layout.app,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "https",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
      LC_ALL: "C",
    })
    const { args } = gitCommand(layout, "/bin", "https")
    for (const setting of [
      "core.hooksPath=/dev/null",
      "credential.helper=",
      "protocol.allow=never",
      "protocol.https.allow=always",
    ])
      expect(args).toContain(setting)
    expect(args).not.toContain("protocol.file.allow=always")
  })
})

describe.skipIf(process.platform === "win32")("the mirror", () => {
  it("brings main, and follows one that was rewritten", async () => {
    const first = commit("a", "1")
    const second = commit("b", "2")
    const s = source()
    expect(await s.main()).toBeUndefined()
    expect(await s.fetchMain()).toBe(true)
    expect(await s.main()).toBe(second)
    expect(await s.isAncestor(first, second)).toBe(true)
    expect(await s.isAncestor(second, first)).toBe(false)
    git("reset", "--quiet", "--hard", first)
    const other = commit("c", "3")
    expect(await s.fetchMain()).toBe(true)
    expect(await s.main()).toBe(other)
    expect(await s.isAncestor(second, other)).toBe(false)
    expect(await s.isAncestor("f".repeat(40), other)).toBe(false)
  })

  it("says so when the repository cannot be reached", async () => {
    commit("a", "1")
    expect(await source(join(dir, "nowhere")).fetchMain()).toBe(false)
  })

  it("lists what main gained, and reads it without checking it out", async () => {
    const first = commit("whats-new/a.json", "{}")
    const second = commit("whats-new/b.json", "[1]", "feat: b")
    const third = commit("big", "x".repeat(2_000), "fix: big")
    const s = source()
    await s.fetchMain()
    expect(await s.newer(first, 10)).toEqual([third, second])
    expect(await s.newer(first, 1)).toEqual([third])
    expect(await s.subjects(first, third)).toEqual(["fix: big", "feat: b"])
    expect(await s.names(third, "whats-new")).toEqual(["a.json", "b.json"])
    expect(await s.names(third, "none")).toEqual([])
    expect(await s.file(third, "whats-new/b.json", 100)).toBe("[1]")
    expect(await s.file(third, "big", 1_999)).toBeUndefined()
    expect(await s.file(first, "big", 9_999)).toBeUndefined()
    expect(await s.differs(first, third, ["whats-new"])).toBe(true)
    expect(await s.differs(second, third, ["whats-new"])).toBe(false)
    expect(await s.updatable(third)).toBe(false)
    const engine = commit("infra/update/run.ts", "")
    await s.fetchMain()
    expect(await s.updatable(engine)).toBe(true)
    await expect(s.subjects("f".repeat(40), third)).rejects.toThrow("git log")
  })

  it("makes a directory that is exactly the commit, over whatever was there", async () => {
    const first = commit("a", "1")
    commit("a", "2")
    const s = source()
    await s.fetchMain()
    const version = versionDir(layout, first)
    mkdirSync(version)
    writeFileSync(join(version, "half"), "")
    await s.addVersion(first)
    expect(readFileSync(join(version, "a"), "utf8")).toBe("1")
    expect(existsSync(join(version, "half"))).toBe(false)
    expect(await s.problemWith(first)).toBeUndefined()
    writeFileSync(join(version, "a"), "changed")
    expect(await s.problemWith(first)).toContain("not exactly")
    writeFileSync(join(version, "a"), "1")
    writeFileSync(join(version, "extra"), "")
    expect(await s.problemWith(first)).toContain("not exactly")
    // Removed by hand or by a clean-up, and made once more.
    rmSync(version, { recursive: true })
    await s.prune()
    expect(await s.problemWith(first)).toContain("not at its commit")
    await s.addVersion(first)
    await expect(s.addVersion("f".repeat(40))).rejects.toThrow("git worktree")
  })

  it("makes a version nobody else can write to, whatever the shell's umask", async () => {
    const first = commit("a", "1")
    const s = source()
    await s.fetchMain()
    const before = process.umask(0o002)
    try {
      await s.addVersion(first)
    } finally {
      process.umask(before)
    }
    expect(statSync(versionDir(layout, first)).mode & 0o777).toBe(0o700)
  })

  it("runs no hook and reads no setting of whoever's Mac it is", async () => {
    const first = commit("a", "1")
    const marker = join(dir, "hooked")
    // Where git would look for the owner's settings, if it looked.
    mkdirSync(join(dir, "hooks"))
    for (const hook of ["post-checkout", "reference-transaction"])
      writeFileSync(
        join(dir, "hooks", hook),
        `#!/bin/sh\ntouch '${marker}'\n`,
        { mode: 0o755 }
      )
    const config = `[core]\n\thooksPath = ${join(dir, "hooks")}\n[url "${join(dir, "evil")}"]\n\tinsteadOf = ${origin}\n`
    writeFileSync(join(dir, ".gitconfig"), config)
    vi.stubEnv("HOME", dir)
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(dir, ".gitconfig"))
    try {
      const s = source()
      expect(await s.fetchMain()).toBe(true)
      await s.addVersion(first)
    } finally {
      vi.unstubAllEnvs()
    }
    expect(existsSync(marker)).toBe(false)
  })

  it("fetches commits of a checkout that no branch names any more", async () => {
    const first = commit("a", "1")
    const second = commit("b", "2")
    git("reset", "--quiet", "--hard", first)
    git("checkout", "--quiet", "--detach")
    const s = source()
    expect(await s.fetchFromCheckout(origin, [second, first])).toBe(true)
    expect(await s.has(second)).toBe(true)
    expect(await s.fetchFromCheckout("/nowhere", [second])).toBe(true)
    expect(await s.fetchFromCheckout(origin, ["f".repeat(40)])).toBe(false)
    expect(await s.fetchFromCheckout(origin, ["main"])).toBe(false)
  })

  it("is not stopped for ever by the lock file of a git that lost its power", async () => {
    commit("a", "1")
    const real = realSource(layout, process.env)
    // Only its own preparation runs here: eido's real address is never asked.
    await real.fetchFromCheckout(origin, [])
    const lock = join(layout.repo, "refs", "eido", "main.lock")
    mkdirSync(join(lock, ".."), { recursive: true })
    writeFileSync(lock, "")
    await real.fetchFromCheckout(origin, [])
    expect(existsSync(lock)).toBe(true)
    const old = new Date(Date.now() - 60 * 60_000)
    utimesSync(lock, old, old)
    await real.fetchFromCheckout(origin, [])
    expect(existsSync(lock)).toBe(false)
  })
})
