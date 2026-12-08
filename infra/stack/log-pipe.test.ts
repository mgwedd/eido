import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { diskLogFile } from "./log-file.ts"
import { parsePipeArgs, pipeChild, runLogPipe } from "./log-pipe.ts"

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-log-pipe-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const AT = new Date("2030-01-02T09:00:00.000Z")

describe("parsePipeArgs", () => {
  it("reads the component, the log file and the command", () => {
    expect(
      parsePipeArgs(["web", "/l/web.log", "node", "next", "start"])
    ).toEqual({
      component: "web",
      logFile: "/l/web.log",
      command: "node",
      args: ["next", "start"],
    })
  })

  it("refuses an unknown component, or a missing file or command", () => {
    expect(parsePipeArgs(["browser", "/l/x.log", "node"])).toBeUndefined()
    expect(parsePipeArgs(["web", "", "node"])).toBeUndefined()
    expect(parsePipeArgs(["web", "/l/web.log"])).toBeUndefined()
    expect(parsePipeArgs([])).toBeUndefined()
  })
})

describe("pipeChild", () => {
  it("writes both streams as JSONL records, then the exit, and returns the code", async () => {
    const path = join(dir, "logs", "core.log")
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let exit: (code: number | null) => void = () => undefined
    const exited = new Promise<number | null>((resolve) => {
      exit = resolve
    })
    const piped = pipeChild(
      "core",
      { stdout, stderr, exited },
      diskLogFile(path),
      () => AT
    )
    stdout.write(
      '{"ts":"2030-01-02T08:59:00.000Z","level":"info","component":"core","event":"started","password":"hunter2"}\n'
    )
    stderr.end("(node:1) Warning: something deprecated")
    stdout.end()
    exit(3)
    expect(await piped).toBe(3)
    expect(readFileSync(path, "utf8").trimEnd().split("\n")).toEqual([
      '{"ts":"2030-01-02T09:00:00.000Z","level":"info","component":"supervisor","event":"process.start","service":"core"}',
      '{"ts":"2030-01-02T08:59:00.000Z","level":"info","component":"core","event":"started","password":"[redacted]"}',
      '{"ts":"2030-01-02T09:00:00.000Z","level":"warn","component":"core","event":"output","msg":"(node:1) Warning: something deprecated"}',
      '{"ts":"2030-01-02T09:00:00.000Z","level":"info","component":"supervisor","event":"process.exit","service":"core","exitCode":3}',
    ])
    if (process.platform !== "win32")
      expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it("returns 1 when a signal ended the command", async () => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    stdout.end()
    stderr.end()
    const code = await pipeChild(
      "web",
      { stdout, stderr, exited: Promise.resolve(null) },
      diskLogFile(join(dir, "web.log")),
      () => AT
    )
    expect(code).toBe(1)
    expect(readFileSync(join(dir, "web.log"), "utf8")).toContain(
      '"event":"process.exit","service":"web","exitCode":null'
    )
  })
})

describe("runLogPipe", () => {
  it("runs a real command and leaves only JSON lines in its log", async () => {
    const path = join(dir, "web.log")
    const code = await runLogPipe([
      "web",
      path,
      process.execPath,
      "-e",
      'console.log("ready"); console.error("Error: boom owner@example.test"); process.exit(4)',
    ])
    expect(code).toBe(4)
    const records = readFileSync(path, "utf8")
      .trimEnd()
      .split("\n")
      .map((line): unknown => JSON.parse(line))
    expect(records).toEqual([
      expect.objectContaining({
        component: "supervisor",
        event: "process.start",
      }),
      expect.objectContaining({
        component: "web",
        level: "info",
        event: "output",
        msg: "ready",
      }),
      expect.objectContaining({
        component: "web",
        level: "error",
        event: "output",
        msg: "Error: boom [redacted-email]",
      }),
      expect.objectContaining({ event: "process.exit", exitCode: 4 }),
    ])
  }, 30_000)

  it("reports usage and runs nothing for bad arguments", async () => {
    expect(await runLogPipe(["nobody"])).toBe(2)
  })

  it("logs a command that cannot start as exit 127", async () => {
    const path = join(dir, "gate.log")
    expect(await runLogPipe(["gate", path, join(dir, "no-such-command")])).toBe(
      127
    )
    expect(readFileSync(path, "utf8")).toContain('"exitCode":127')
  }, 30_000)
})

describe("diskLogFile", () => {
  it("tightens an existing world-readable log to 0600", () => {
    if (process.platform === "win32") return
    const path = join(dir, "gate.log")
    writeFileSync(path, "")
    chmodSync(path, 0o644)
    diskLogFile(path).append("x\n")
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })
})
