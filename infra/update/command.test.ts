import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import { createCommand } from "./command.ts"

const sh = (
  script: string,
  options: Partial<Parameters<ReturnType<typeof createCommand>>[2]> = {},
  echo?: (text: string) => void
) =>
  createCommand(echo)("/bin/sh", ["-c", script], {
    env: { PATH: "/usr/bin:/bin" },
    timeoutMs: 20_000,
    ...options,
  })
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const gone = async (pid: number) => {
  for (let tries = 0; tries < 50 && alive(pid); tries++)
    await new Promise((resolve) => setTimeout(resolve, 100))
  return !alive(pid)
}

describe.skipIf(process.platform === "win32")("a long command", () => {
  it("runs where and with what it is told, and inherits nothing", async () => {
    const // A program names its directory without links, and the Mac's temporary one is behind one.
      dir = realpathSync(mkdtempSync(join(tmpdir(), "eido-command-")))
    vi.stubEnv("EIDO_TEST_SECRET", "x")
    const heard: string[] = []
    const run = await sh(
      'pwd; echo "[$EIDO_TEST_SECRET]"; echo no >&2; exit 3',
      { cwd: dir },
      (text) => heard.push(text)
    )
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true })
    expect(run.code).toBe(3)
    expect(run.stdout).toContain(dir)
    expect(run.stdout).toContain("[]")
    expect(run.stderr).toBe("no\n")
    expect(heard.join("")).toContain("no\n")
  })

  it("says that a program is not there", async () => {
    const run = await createCommand()("/no/such/program", [], {
      env: {},
      timeoutMs: 1_000,
    })
    expect(run.code).toBe(127)
    expect(run.stderr).toContain("ENOENT")
  })

  it("ends a build that hangs, with everything it started", async () => {
    const run = await sh("sleep 60 & echo $!; wait", { timeoutMs: 300 })
    expect(run.code).not.toBe(0)
    expect(run.stderr).toContain("it took too long")
    expect(await gone(Number(run.stdout.trim()))).toBe(true)
  })

  it("does not wait for ever for what a command left running", async () => {
    const run = await sh("sleep 60 & echo $!")
    expect(run.code).toBe(0)
    expect(await gone(Number(run.stdout.trim()))).toBe(true)
  })

  it("ends when it is asked to, also before it began", async () => {
    const abort = new AbortController()
    const run = sh("sleep 60", { signal: abort.signal })
    setTimeout(() => abort.abort(), 100)
    expect((await run).stderr).toContain("it was stopped")
    const never = await sh("sleep 60", { signal: abort.signal })
    expect(never.code).not.toBe(0)
  })

  it("ends one that prints without end, and keeps no more than the cap", async () => {
    const run = await sh("yes", { maxBytes: 100_000 })
    expect(run.code).not.toBe(0)
    expect(run.stderr).toContain("it printed too much")
    expect(run.stdout.length).toBeLessThanOrEqual(100_000)
  })
})
