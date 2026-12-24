import { describe, expect, it } from "vitest"

import { buildStackConfig } from "./config.ts"
import {
  findUpdate,
  publicRemote,
  remoteMainCommand,
  type UpdateDeps,
} from "./update-check.ts"

const HEAD = "a".repeat(40)
const OLD = "b".repeat(40)
const NEW = "c".repeat(40)
const RUN = "/home/u/Library/Application Support/eido-dev/run"
const HOUR = 60 * 60_000

const config = buildStackConfig({
  mode: "prod",
  env: {},
  home: "/home/u",
  repoRoot: "/repo",
  nodePath: "node",
  tailnetHost: "node.example.ts.net",
})

/** A checkout on main at HEAD, running HEAD, with its dependencies installed, GitHub at HEAD and asking it turned on. */
function checkout() {
  const files = new Map([
    ["/repo/pnpm-lock.yaml", "lock 1"],
    ["/repo/node_modules/.pnpm/lock.yaml", "lock 1"],
    [`${RUN}/running-commit`, `${HEAD}\n`],
  ])
  const state = {
    head: HEAD as string | undefined,
    branch: "main",
    github: HEAD as string | undefined,
    /** The commits HEAD holds; `merge-base` fails for any other, known to the clone or not. */
    merged: [HEAD, OLD],
    now: 0,
    asked: 0,
  }
  const answer = (stdout: string | undefined) =>
    stdout === undefined
      ? { code: 128, stdout: "", stderr: "fatal" }
      : { code: 0, stdout: `${stdout}\n`, stderr: "" }
  const deps: UpdateDeps = {
    platform: "darwin",
    env: { EIDO_UPDATE_CHECK: "1" },
    repoRoot: "/repo",
    exec: (command, args) => {
      const line = [command, ...args].join(" ")
      if (line === "git -C /repo rev-parse HEAD")
        return Promise.resolve(answer(state.head))
      if (line === "git -C /repo rev-parse --abbrev-ref HEAD")
        return Promise.resolve(answer(state.branch))
      const commit = /^git -C \/repo merge-base --is-ancestor (\w+) HEAD$/.exec(
        line
      )?.[1]
      return Promise.resolve(
        answer(
          commit !== undefined && state.merged.includes(commit) ? "" : undefined
        )
      )
    },
    now: () => state.now,
    files: {
      exists: (path) => files.has(path),
      read: (path) => files.get(path),
      write: (path, text) => files.set(path, text),
    },
    remoteMain: () => {
      state.asked++
      return Promise.resolve(state.github)
    },
  }
  const find = (options: { running?: boolean; wait?: boolean } = {}) =>
    findUpdate(deps, config, { running: true, wait: true, ...options })
  return { files, state, deps, find }
}

describe("findUpdate", () => {
  it("names the commit that runs when nothing waits", async () => {
    expect(await checkout().find()).toEqual({
      summary: "running aaaaaaa, the newest on GitHub",
    })
  })

  it("says what was pulled does not run yet, with one command that needs no pull", async () => {
    const c = checkout()
    c.files.set(`${RUN}/running-commit`, `${OLD}\n`)
    expect(await c.find()).toEqual({
      summary:
        "Pulled but not running yet: this checkout is at aaaaaaa, eido runs bbbbbbb",
      command: "cd '/repo' && pnpm stack:update",
    })
    // Stopped, it runs no commit at all.
    expect(await c.find({ running: false })).toEqual({
      summary: "this checkout is at aaaaaaa, the newest on GitHub",
    })
  })

  it("says when the lockfile is not the one that was installed", async () => {
    const c = checkout()
    c.files.set("/repo/pnpm-lock.yaml", "lock 2")
    expect(await c.find()).toEqual({
      summary: "Dependencies out of date",
      command: "cd '/repo' && pnpm stack:update",
    })
  })

  it("says when GitHub has a newer main, with a command that pulls it", async () => {
    const c = checkout()
    c.state.github = NEW
    expect(await c.find()).toEqual({
      summary: "A newer version is on GitHub",
      command: "cd '/repo' && git pull && pnpm stack:update",
    })
    c.files.set("/repo/pnpm-lock.yaml", "lock 2")
    expect((await c.find()).summary).toBe(
      "Dependencies out of date. A newer version is on GitHub"
    )
  })

  it("does not call an older main newer, as when this checkout has commits of its own", async () => {
    const c = checkout()
    c.state.github = OLD
    expect((await c.find()).command).toBeUndefined()
  })

  it("asks GitHub once a day, and still compares its answer after a pull", async () => {
    const c = checkout()
    c.state.github = NEW
    await c.find()
    c.state.now = 23 * HOUR
    await c.find()
    expect(c.state.asked).toBe(1)
    c.state.merged.push(NEW)
    expect((await c.find()).command).toBeUndefined()
    c.state.now = 24 * HOUR
    await c.find()
    expect(c.state.asked).toBe(2)
  })

  it("goes on without an answer offline, and asks again an hour later", async () => {
    const c = checkout()
    c.state.github = undefined
    expect(await c.find()).toEqual({ summary: "running aaaaaaa" })
    c.state.now = HOUR - 1
    await c.find()
    expect(c.state.asked).toBe(1)
    c.state.now = HOUR
    await c.find()
    expect(c.state.asked).toBe(2)
  })

  it("does not wait for GitHub for the Admin page, and shows the answer at the next look", async () => {
    const c = checkout()
    let reply: (commit: string) => void = () => undefined
    c.deps.remoteMain = () =>
      new Promise((resolve) => {
        reply = resolve
      })
    expect((await c.find({ wait: false })).command).toBeUndefined()
    reply(NEW)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((await c.find({ wait: false })).summary).toBe(
      "A newer version is on GitHub"
    )
  })

  it("goes on when the ask or keeping its answer fails", async () => {
    const c = checkout()
    c.deps.files.write = () => {
      throw new Error("ENOSPC")
    }
    expect((await c.find()).command).toBeUndefined()
    c.deps.remoteMain = () => Promise.reject(new Error("no git"))
    expect((await c.find()).command).toBeUndefined()
  })

  it.each([
    ["is not set", {}],
    ["is 0", { EIDO_UPDATE_CHECK: "0" }],
  ])(
    "never asks GitHub when EIDO_UPDATE_CHECK %s, and still says what this Mac knows",
    async (_, env) => {
      const c = checkout()
      c.deps.env = env
      c.state.github = NEW
      // An answer from when it was on is not used either.
      c.files.set(
        `${RUN}/update-check.json`,
        JSON.stringify({ askedAt: 0, commit: NEW })
      )
      expect(await c.find()).toEqual({ summary: "running aaaaaaa" })
      c.files.set(`${RUN}/running-commit`, `${OLD}\n`)
      c.files.set("/repo/pnpm-lock.yaml", "lock 2")
      expect(await c.find()).toEqual({
        summary:
          "Pulled but not running yet: this checkout is at aaaaaaa, eido runs bbbbbbb. Dependencies out of date",
        command: "cd '/repo' && pnpm stack:update",
      })
      expect(c.state.asked).toBe(0)
    }
  )

  it("never asks GitHub on another branch", async () => {
    const c = checkout()
    c.state.branch = "feature"
    c.state.github = NEW
    expect((await c.find()).command).toBeUndefined()
    expect(c.state.asked).toBe(0)
  })

  it("says so when this is not a git checkout", async () => {
    const c = checkout()
    c.state.head = undefined
    expect(await c.find()).toEqual({
      summary: "this is not a git checkout, so updates are not checked",
    })
    expect(c.state.asked).toBe(0)
  })
})

describe("publicRemote", () => {
  it.each([
    ["git@github.com:example/eido.git\n"],
    ["ssh://git@github.com/example/eido"],
    ["https://github.com/example/eido.git"],
    [["https:/", "someone:token@github.com", "example/eido/"].join("/")],
  ])("asks %s over https with no credential in the address", (url) => {
    expect(publicRemote(url)).toBe("https://github.com/example/eido.git")
  })

  it.each([
    ["git@example.invalid:example/eido.git"],
    ["https://github.com.example.invalid/example/eido"],
    ["/srv/eido"],
  ])("asks nothing of %s", (url) => {
    expect(publicRemote(url)).toBeUndefined()
  })
})

describe("remoteMainCommand", () => {
  const URL = "https://github.com/example/eido.git"

  it("asks that address over https only, with no stored credential and no rewrite of the owner's", () => {
    expect(remoteMainCommand(URL).args).toEqual([
      "-c",
      "credential.helper=",
      "-c",
      `url.${URL}.insteadOf=${URL}`,
      "-c",
      "protocol.allow=never",
      "-c",
      "protocol.https.allow=always",
      "ls-remote",
      URL,
      "refs/heads/main",
    ])
  })

  it("lets git use no other protocol and open no prompt", () => {
    expect(remoteMainCommand(URL).env).toEqual({
      GIT_ALLOW_PROTOCOL: "https",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
    })
  })
})
