import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { env as shell } from "node:process"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { validateStackUpdate } from "@eido/schemas"

import type { Deps } from "../stack/cli.ts"
import { ok, world } from "../stack/test-support.ts"
import { makeApp, pointCurrent, writeWhole } from "./files.ts"
import { EMPTY_HISTORY, formatHistory } from "./history.ts"
import { formatJournal, type Journal } from "./journal.ts"
import { appLayout, versionDir } from "./layout.ts"
import { until } from "./rehearsal.test-support.ts"
import { ID, NEW, OLD } from "./test-support.ts"
import { markBuilt, markUnfinished, webSettings } from "./version.ts"
import {
  commitAtStart,
  readCredential,
  readStepsDone,
  runInstalled,
  supervisorUpdates,
  updateMain,
} from "./wiring.ts"

const uid = process.getuid?.() ?? -1
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-wiring-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe("what the supervisor reads", () => {
  it("finds the owner's key in the gate's database, and writes nothing to it", () => {
    const path = join(dir, "eido-control.db")
    expect(readCredential(path, "a")).toBeUndefined()
    expect(existsSync(path)).toBe(false)
    const db = new DatabaseSync(path)
    db.exec(`CREATE TABLE credentials (credential_id TEXT, public_key TEXT, kind TEXT, revoked_at TEXT);
      INSERT INTO credentials VALUES ('a', 'key', 'device', NULL), ('b', 'old', 'passkey', '2026-01-01')`)
    db.close()
    const before = readFileSync(path)
    expect(readCredential(path, "a")).toEqual({
      publicKey: "key",
      kind: "device",
      revoked: false,
    })
    expect(readCredential(path, "b")?.revoked).toBe(true)
    expect(readCredential(path, "a' OR 1=1 --")).toBeUndefined()
    expect(readFileSync(path).equals(before)).toBe(true)
  })

  it("reads what was done in the guided setup, and skips what it does not know", () => {
    const record = { step: "a/b", version: 2, state: "done" }
    expect(
      readStepsDone(
        JSON.stringify({ records: [{ ...record, at: "x" }, 7, { step: 1 }] })
      )
    ).toEqual([record])
    for (const text of [undefined, "{", "{}", "[]", "null"])
      expect(readStepsDone(text)).toEqual([])
  })
})

const posix = describe.skipIf(process.platform === "win32")

posix("which commit an eido runs that did not write it down", () => {
  it("is the one the checkout was at when its gate started", async () => {
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-C",
          dir,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          ...args,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, GIT_COMMITTER_DATE: args.at(-1) },
        }
      ).trim()
    git("init", "--quiet")
    git("commit", "--quiet", "--allow-empty", "-m", "2026-01-01T00:00:00Z")
    const old = git("rev-parse", "HEAD")
    git("commit", "--quiet", "--allow-empty", "-m", "2026-01-03T00:00:00Z")
    const pid = join(dir, "gate.pid")
    const stack: Pick<Deps, "exec" | "repoRoot"> = {
      repoRoot: dir,
      exec: (command, args) => {
        try {
          const stdout = execFileSync(command, [...args], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          })
          return Promise.resolve({ code: 0, stdout, stderr: "" })
        } catch {
          return Promise.resolve({ code: 1, stdout: "", stderr: "" })
        }
      },
    }
    expect(await commitAtStart(stack, pid)).toBeUndefined()
    writeFileSync(pid, "")
    const at = new Date("2026-01-02T00:00:00Z")
    utimesSync(pid, at, at)
    expect(await commitAtStart(stack, pid)).toBe(old)
    expect(
      await commitAtStart({ ...stack, repoRoot: "/nowhere" }, pid)
    ).toBeUndefined()
  })
})

/** The stack's fakes on real directories, as the update's own files are real. */
function stackOn(options: Parameters<typeof world>[0] = {}) {
  const stackDir = join(dir, "stack")
  const w = world({ agentLoaded: true, head: NEW, ...options })
  const stack: Deps = {
    ...w.deps,
    home: dir,
    uid,
    env: {
      ...w.deps.env,
      PATH: shell["PATH"],
      EIDO_STACK_DIR: stackDir,
      EIDO_STACK_LOG_DIR: dir,
    },
    clock: { ...w.deps.clock, now: Date.now },
  }
  const layout = appLayout(stackDir, dir)
  mkdirSync(stackDir, { mode: 0o700 })
  return { w, stack, layout, stackDir }
}

posix("the supervisor's part", () => {
  it("shows what runs, what was found and what is on its way", async () => {
    const { stack: own, stackDir, layout, w } = stackOn()
    // The fake launchd knows user 501; the files are this user's.
    const stack = { ...own, uid: 501 }
    w.files.set(join(dir, "Library/LaunchAgents/com.eido.stack.plist"), "x")
    const updates = supervisorUpdates({ stack, uid, log: () => undefined })
    const view = async () => {
      const reply = await updates.routes.handle("GET", "/update", "")
      const checked = validateStackUpdate(reply?.body)
      if (!checked.ok) throw new Error(checked.errors.join("; "))
      return checked.value
    }
    expect(await view()).toMatchObject({ blocked: "no_running_version" })
    mkdirSync(join(stackDir, "run"))
    writeFileSync(join(stackDir, "run", "running-commit"), OLD)
    expect(await view()).toMatchObject({ running: { commit: OLD } })
    expect((await view()).blocked).toBeUndefined()

    makeApp(layout)
    writeWhole(
      layout.history,
      formatHistory({
        ...EMPTY_HISTORY,
        found: {
          from: OLD,
          commit: NEW,
          news: [],
          details: [],
          more: 0,
          databaseChanges: false,
          macSteps: [],
          testsNotRun: [],
        },
      })
    )
    const { offer } = await view()
    expect(offer?.commit).toBe(NEW)
    // The real key check, against a database that has no such key.
    const { signUpdate, createDevice } =
      await import("./signing.test-support.ts")
    const { offerPayload } = await import("./offer.ts")
    if (offer === undefined) throw new Error("no offer")
    const refused = await updates.routes.handle(
      "POST",
      "/update/start",
      JSON.stringify(signUpdate(createDevice(), offerPayload(offer)))
    )
    expect(refused?.status).toBe(403)
    expect(existsSync(layout.journal)).toBe(false)
    await updates.routes.handle("POST", "/update/seen", "")
  })

  it("knows whether its own code is the version that is installed", () => {
    const { stack, layout } = stackOn()
    const isCurrent = (repoRoot: string) =>
      supervisorUpdates({
        stack: { ...stack, repoRoot },
        uid,
        log: () => undefined,
      }).isCurrent()
    makeApp(layout)
    expect(isCurrent("/checkout")).toBe(true)
    for (const commit of [OLD, NEW]) mkdirSync(versionDir(layout, commit))
    pointCurrent(layout, NEW)
    expect(isCurrent(versionDir(layout, NEW))).toBe(true)
    expect(isCurrent(versionDir(layout, OLD))).toBe(false)
    expect(isCurrent("/checkout")).toBe(false)
  })

  it("goes on with an update from a version that is whole, while its own is made again", async () => {
    const { stack, layout } = stackOn()
    makeApp(layout)
    const own = versionDir(layout, OLD)
    for (const commit of [OLD, NEW]) {
      const version = versionDir(layout, commit)
      mkdirSync(join(version, "infra", "stack"), { recursive: true })
      writeFileSync(join(version, "infra", "stack", "bin.ts"), "")
      mkdirSync(join(version, "apps", "web", ".next-live"), { recursive: true })
      mkdirSync(join(version, "node_modules"))
      markBuilt(version, webSettings(layout.webEnv))
    }
    pointCurrent(layout, NEW)
    const nodePath = join(dir, "node")
    const ran = join(dir, "ran")
    writeFileSync(nodePath, `#!/bin/sh\necho "$@" > "${ran}"\n`, {
      mode: 0o755,
    })
    const startsFrom = async (repoRoot: string) => {
      rmSync(ran, { force: true })
      supervisorUpdates({
        stack: { ...stack, repoRoot, nodePath },
        uid,
        log: () => undefined,
      }).recover()
      const args = () => (existsSync(ran) ? readFileSync(ran, "utf8") : "")
      await until("the runner", 10_000, () => args().endsWith("\n"))
      return args().split(" ").at(-1)?.trim()
    }
    const runner = (root: string) => join(root, "infra/update/runner-main.ts")
    expect(await startsFrom(own)).toBe(runner(own))
    expect(await startsFrom("/checkout")).toBe(runner("/checkout"))
    // Its packages are being installed again.
    markUnfinished(own)
    expect(await startsFrom(own)).toBe(runner(layout.current))
  })

  it("removes old versions, but never while an update runs", async () => {
    const { stack, layout } = stackOn()
    const updates = supervisorUpdates({ stack, uid, log: () => undefined })
    expect(await updates.clean()).toBe(false)
    makeApp(layout)
    mkdirSync(versionDir(layout, OLD))
    const journal: Journal = {
      format: 1,
      id: ID,
      kind: "app",
      commit: NEW,
      startedAt: Date.now(),
      phase: "getting",
      news: [],
    }
    writeWhole(layout.journal, formatJournal(journal))
    expect(await updates.clean()).toBe(false)
    // Ended, and the rest is its own runner's to do.
    const ended = { ...EMPTY_HISTORY, ended: ID }
    writeWhole(layout.history, formatHistory(ended))
    expect(await updates.clean()).toBe(false)
    rmSync(layout.journal)
    expect(await updates.clean()).toBe(true)
    expect(existsSync(versionDir(layout, OLD))).toBe(false)
  })
})

posix("stack update and stack trial", () => {
  it("keep the way of the split plane and of Windows, in place", async () => {
    for (const change of [
      { settings: { text: "EIDO_STACK_PLANE=split\n" } },
      {},
    ]) {
      const w = world({ ...change, head: NEW })
      const stack =
        "settings" in change
          ? w.deps
          : { ...w.deps, platform: "win32" as const }
      await updateMain(["update"], stack)
      // The restart's own words: it built beside what ran, or said why not.
      expect([...w.out, ...w.err].join("\n")).toMatch(
        /pnpm turbo run build|Nothing was running/
      )
    }
  })

  it("say what is wrong with the arguments or the place", async () => {
    const { stack, w } = stackOn()
    expect(await updateMain(["update", "--now"], stack)).toBe(2)
    expect(await updateMain(["trial"], stack)).toBe(2)
    expect(await updateMain(["trial", "--check"], stack)).toBe(2)
    expect(w.err.join("\n")).toContain("only an update runs a trial")
    // Nothing of this checkout, which is none, can be fetched.
    expect(
      await updateMain(["update"], { ...stack, repoRoot: join(dir, "none") })
    ).toBe(1)
    expect(w.err.at(-1)).toContain("could not read this checkout")
  })

  it("refuse an app directory that others can write", async () => {
    const { stack, layout, w } = stackOn()
    mkdirSync(layout.app)
    execFileSync("chmod", ["777", layout.app])
    expect(await updateMain(["update"], stack)).toBe(1)
    expect(w.err.at(-1)).toContain("can be changed by others")
  })

  it("start the installed version again when it is this commit", async () => {
    const { stack, layout } = stackOn()
    makeApp(layout)
    const version = versionDir(layout, NEW)
    mkdirSync(join(version, "infra", "stack"), { recursive: true })
    writeFileSync(
      join(version, "infra", "stack", "bin.ts"),
      "process.exit(process.argv[2] === 'restart' ? 0 : 9)"
    )
    pointCurrent(layout, NEW)
    const real = {
      ...stack,
      nodePath: process.execPath,
      exec: (_: string, args: readonly string[]) =>
        Promise.resolve(ok(args.includes("status") ? "" : NEW)),
    }
    expect(await updateMain(["update"], real)).toBe(0)
    expect(await runInstalled(layout, real, ["status"])).toBe(9)
    expect(await runInstalled(layout, { nodePath: "/no/such/node" }, [])).toBe(
      127
    )
  })
})
