import { spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { CHILD_ENV, childArgs, runInChild } from "./sandbox"

const HERE = dirname(fileURLToPath(import.meta.url))
const HOSTILE = join(HERE, "hostile")
const TS_HOOKS = join(HERE, "..", "ts-hooks.ts")
let tmp: string
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "eido-sandbox-"))
})
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

const run = (entry: string, resultBytes = 1024 * 1024) =>
  runInChild({
    entry: join(HOSTILE, entry),
    payload: {},
    tmpRoot: tmp,
    limits: { timeoutMs: 20_000, heapMiB: 128, resultBytes },
  })

describe("childArgs", () => {
  it("caps the heap, disables eval, preloads the watchdog first and the no-network module last", () => {
    const args = childArgs("/entry.ts", "/job.json", 64, {
      parent: 41,
      deadline: 1_700_000_000_000,
    })
    expect(args.slice(0, 2)).toEqual([
      "--max-old-space-size=64",
      "--disallow-code-generation-from-strings",
    ])
    expect(args[3]).toBe("--import")
    expect(args[4]?.endsWith("watchdog.ts")).toBe(true)
    expect(args.at(-5)?.endsWith("no-network.ts")).toBe(true)
    expect(args.slice(-4)).toEqual([
      "/entry.ts",
      "/job.json",
      "--parse-parent=41",
      "--parse-deadline=1700000000000",
    ])
  })

  it("gives the child an empty, frozen environment", () => {
    expect(CHILD_ENV).toEqual({})
    expect(Object.isFrozen(CHILD_ENV)).toBe(true)
  })
})

describe("runInChild", { timeout: 60_000 }, () => {
  it("is crashed when the child exits non-zero", async () => {
    expect(await run("fail.test-support.ts")).toEqual({
      ok: false,
      reason: "crashed",
      detail: "the parser exited with 3",
    })
  })

  it("does not return child paths or plaintext emitted to its output streams", async () => {
    const outcome = await run("secret-output.test-support.ts")
    expect(outcome).toEqual({
      ok: false,
      reason: "crashed",
      detail: "the parser exited with 7",
    })
    expect(JSON.stringify(outcome)).not.toContain("synthetic plaintext marker")
    expect(JSON.stringify(outcome)).not.toContain(tmp)
  })

  it("creates the private root, work directory and child job with restrictive modes", async () => {
    const outcome = await run("modes.test-support.ts")
    expect(outcome).toEqual({
      ok: true,
      value: { root: 0o700, work: 0o700, job: 0o600 },
    })
  })

  it("is crashed when the child exits without a result", async () => {
    expect(await run("silent.test-support.ts")).toEqual({
      ok: false,
      reason: "crashed",
      detail: "the parser exited without a result",
    })
  })

  it("is crashed when the result is not JSON", async () => {
    expect(await run("garbage.test-support.ts")).toEqual({
      ok: false,
      reason: "crashed",
      detail: "the parser's result is not JSON",
    })
  })

  it("is oversize when the result is larger than the parent will read", async () => {
    expect(await run("env.test-support.ts", 4)).toEqual({
      ok: false,
      reason: "oversize",
      detail: "the parser's result is too large",
    })
  })

  it("removes every work dir it made", () => {
    expect(readdirSync(tmp)).toEqual([])
  })
})

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (!done()) {
    if (Date.now() > end) return false
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return true
}

// These children loop forever, so each test kills what it started even when it fails.
describe("the parse child's watchdog", { timeout: 60_000 }, () => {
  let dir: string
  const started: number[] = []
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "eido-watchdog-"))
  })
  afterAll(() => {
    for (const pid of started) {
      try {
        process.kill(-pid, "SIGKILL")
      } catch {
        // already gone
      }
    }
    rmSync(dir, { recursive: true, force: true })
  })

  it("kills a child whose parent was killed", async () => {
    const pidFile = join(dir, "orphan.pid")
    const parent = spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        TS_HOOKS,
        join(HERE, "orphan-parent.test-support.ts"),
        join(dir, "orphan-scratch"),
        pidFile,
      ],
      { stdio: "ignore" }
    )
    expect(await until(() => existsSync(pidFile), 30_000)).toBe(true)
    const child = Number(readFileSync(pidFile, "utf8"))
    started.push(child)
    expect(gone(child)).toBe(false)
    parent.kill("SIGKILL")
    expect(await until(() => gone(child), 5000)).toBe(true)
  })

  it("kills a child at its deadline when its parent's timer never fires", async () => {
    const work = join(dir, "deadline")
    mkdirSync(work)
    const jobPath = join(work, "job.json")
    const pidFile = join(work, "child.pid")
    writeFileSync(
      jobPath,
      JSON.stringify({
        resultPath: join(work, "result.json"),
        workDir: work,
        payload: { pidFile },
      })
    )
    const begun = Date.now()
    const child = spawn(
      process.execPath,
      childArgs(join(HOSTILE, "loop.test-support.ts"), jobPath, 64, {
        parent: process.pid,
        deadline: begun + 3000,
      }),
      { cwd: work, stdio: "ignore", detached: true }
    )
    if (child.pid !== undefined) started.push(child.pid)
    const signal = await new Promise((resolve) => {
      child.once("exit", (_code, sig) => resolve(sig))
    })
    expect(signal).toBe("SIGKILL")
    expect(existsSync(pidFile)).toBe(true)
    expect(Date.now() - begun).toBeGreaterThanOrEqual(3000)
  })
})
