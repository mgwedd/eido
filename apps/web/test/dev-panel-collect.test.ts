import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  collectDiagnostics,
  probe,
  readTail,
  settingsPresence,
  stackDirs,
  type Tail,
} from "@/lib/dev-panel/collect"

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dev-panel-collect-"))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe("readTail", () => {
  it("reads only the last bytes, from a whole line", async () => {
    const file = join(dir, "big.log")
    const lines = Array.from(
      { length: 1000 },
      (_, i) => `line-${String(i).padStart(4, "0")}`
    )
    await writeFile(file, `${lines.join("\n")}\n`)
    const tail = await readTail(file, 100)
    if (tail.state !== "ok") throw new Error(`tail ${tail.state}`)
    expect(tail.text.length).toBeLessThanOrEqual(100)
    expect(tail.text.startsWith("line-")).toBe(true)
    expect(tail.text.trimEnd().endsWith("line-0999")).toBe(true)
    expect(tail.text).not.toContain("line-0000")
  })

  it("reads a small file whole", async () => {
    const file = join(dir, "small.log")
    await writeFile(file, "one\ntwo\n")
    expect(await readTail(file, 100)).toEqual({
      state: "ok",
      text: "one\ntwo\n",
    })
  })

  it("says missing for no file and unreadable for one it cannot open", async () => {
    expect(await readTail(join(dir, "none.log"))).toEqual({ state: "missing" })
    const locked = join(dir, "locked.log")
    await writeFile(locked, "secret")
    await chmod(locked, 0o000)
    const result = await readTail(locked)
    await chmod(locked, 0o600)
    // Root can read a 000 file; the case only holds for an ordinary user.
    if (process.getuid?.() !== 0)
      expect(result).toEqual({ state: "unreadable" })
    expect(await readTail(dir)).toEqual({ state: "unreadable" })
  })
})

describe("probe", () => {
  it("records status and latency without reading the body", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode("secret body"))
      },
    })
    const cancel = vi.spyOn(body, "cancel")
    const times = [10, 17]
    const result = await probe(
      "gate",
      "http://127.0.0.1:8791/passkey/status",
      () => Promise.resolve(new Response(body, { status: 200 })),
      () => times.shift() ?? 0
    )
    expect(result).toEqual({
      service: "gate",
      url: "http://127.0.0.1:8791/passkey/status",
      state: "up",
      status: 200,
      latencyMs: 7,
    })
    expect(cancel).toHaveBeenCalled()
  })

  it("is down when the fetch fails", async () => {
    const result = await probe(
      "core",
      "http://127.0.0.1:8789/connectors/health",
      () => Promise.reject(new TypeError("fetch failed")),
      () => 5
    )
    expect(result).toMatchObject({ state: "down", status: null, latencyMs: 0 })
  })
})

describe("settingsPresence", () => {
  it("lists names with whether they are set, never values", () => {
    const settings = settingsPresence({
      EIDO_OWNER_EMAIL: "owner@example.test",
      EIDO_EXTRA_THING: "s3cret-value",
      EIDO_TAILNET_HOST: "",
      HOME: "/Users/x",
    })
    expect(settings.find((s) => s.name === "EIDO_OWNER_EMAIL")).toEqual({
      name: "EIDO_OWNER_EMAIL",
      set: true,
    })
    expect(settings.find((s) => s.name === "EIDO_EXTRA_THING")?.set).toBe(true)
    expect(settings.find((s) => s.name === "EIDO_TAILNET_HOST")?.set).toBe(
      false
    )
    expect(settings.some((s) => s.name === "HOME")).toBe(false)
    const text = JSON.stringify(settings)
    expect(text).not.toContain("owner@example.test")
    expect(text).not.toContain("s3cret-value")
  })
})

describe("stackDirs", () => {
  it("places the macOS stack and logs, and honours overrides", () => {
    expect(stackDirs({}, "darwin", "/Users/o")).toEqual({
      stack: "/Users/o/Library/Application Support/eido-dev",
      logs: "/Users/o/Library/Logs/eido-dev",
      gateData: "/Users/o/Library/Application Support/eido-dev/gate",
    })
    expect(
      stackDirs(
        {
          EIDO_STACK_DIR: "/s",
          EIDO_STACK_LOG_DIR: "/l",
          EIDO_GATE_DATA_DIR: "/g",
        },
        "darwin",
        "/Users/o"
      )
    ).toEqual({ stack: "/s", logs: "/l", gateData: "/g" })
  })

  it("places the Linux and Windows stacks", () => {
    expect(stackDirs({}, "linux", "/home/o")).toEqual({
      stack: "/home/o/.local/share/eido-dev",
      logs: "/home/o/.local/state/eido-dev/logs",
      gateData: "/home/o/.local/share/eido-dev/gate",
    })
    expect(stackDirs({ LOCALAPPDATA: "/la" }, "win32", "/h").stack).toBe(
      join("/la", "eido-dev")
    )
    expect(stackDirs({}, "win32", "/h").logs).toBe(
      join("/h", "AppData", "Local", "eido-dev", "logs")
    )
  })
})

describe("collectDiagnostics", () => {
  it("probes the configured ports and reads the four logs", async () => {
    const urls: string[] = []
    const files: string[] = []
    const tails: Record<string, Tail> = {
      "/g/gate.log": {
        state: "ok",
        text: '{"ts":"2026-12-01T10:00:00.000Z","level":"info","component":"gate","event":"started"}\n',
      },
      "/l/core.log": { state: "missing" },
      "/l/web.log": { state: "unreadable" },
      "/l/supervisor.log": {
        state: "ok",
        text: 'llama | starting\n{"ts":"2026-12-01T10:00:01.000Z","level":"info","component":"supervisor","event":"started","password":"hunter2"}\n',
      },
    }
    const result = await collectDiagnostics({
      env: {
        EIDO_STACK_DIR: "/s",
        EIDO_STACK_LOG_DIR: "/l",
        EIDO_GATE_DATA_DIR: "/g",
        EIDO_GATE_PHONE_PORT: "9001",
        EIDO_CORE_PORT: "9002",
      },
      platform: "darwin",
      home: "/h",
      fetch: (input) => {
        urls.push(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url
        )
        return Promise.resolve(new Response(null, { status: 204 }))
      },
      readTail: (path) => {
        files.push(path)
        return Promise.resolve(tails[path] ?? { state: "missing" })
      },
      now: () => new Date("2026-12-01T10:00:05.000Z"),
    })
    expect(urls.sort()).toEqual([
      "http://127.0.0.1:9001/passkey/status",
      "http://127.0.0.1:9002/connectors/health",
    ])
    expect(files.sort()).toEqual([
      "/g/gate.log",
      "/l/core.log",
      "/l/supervisor.log",
      "/l/web.log",
    ])
    expect(result.generatedAt).toBe("2026-12-01T10:00:05.000Z")
    expect(result.logs.map((l) => [l.service, l.state, l.rows.length])).toEqual(
      [
        ["gate", "ok", 1],
        ["core", "missing", 0],
        ["web", "unreadable", 0],
        ["supervisor", "ok", 2],
      ]
    )
    expect(result.logs[3]?.rows[0]?.fields).toEqual({ password: "[redacted]" })
    expect(result.probes.map((p) => [p.service, p.state, p.status])).toEqual([
      ["gate", "up", 204],
      ["core", "up", 204],
    ])
  })
})
