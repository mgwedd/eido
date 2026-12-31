import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

import {
  defaultVaultFile,
  formatCheck,
  meetsEngines,
  nextCommand,
  quote,
  runDoctor,
  type Check,
  type DoctorDeps,
} from "./doctor.ts"
import type { ReaderReply } from "./messages-reader-client.ts"
import type { RunResult } from "./ports.ts"
import type { FileStat } from "./settings.ts"

const HOST = "node.example.ts.net"
const KEYCHAIN = "/home/u/Library/Keychains/eido/eido.keychain-db"
const MODEL =
  "/home/u/Library/Application Support/eido-dev/models/gemma-4-26B_q4_0-it.gguf"
const MODEL_SIZE = 14439363584
const MODEL_SHA =
  "3eca3b8f6d7baf218a7dd6bba5fb59a56ee25fe2d567b6f5f589b4f697eca51d"
const LLAMA_BIN =
  "/home/u/Library/Application Support/eido-dev/llama.cpp/b11149/llama-server"
const E4B =
  "/home/u/Library/Application Support/eido-dev/models/gemma-4-E4B_q4_0-it.gguf"
const E4B_SIZE = 5154941280
const RUN = "/home/u/Library/Application Support/eido-dev/run"
const NO_READER =
  "messages reader: not installed (optional); run pnpm install:messages-reader to read Messages"
const SECRET = "client-secret-value-never-printed"

const lockText = readFileSync(new URL("../model.lock", import.meta.url), "utf8")
const statusJson = readFileSync(
  new URL("../tailscale/fixtures/status.json", import.meta.url),
  "utf8"
)
const ok = (stdout = "", stderr = ""): RunResult => ({
  code: 0,
  stdout,
  stderr,
})
const missing: RunResult = { code: 1, stdout: "", stderr: "" }

const webEnv = (baseUrl = `http://localhost:3000,https://${HOST}:8443`) =>
  [
    "AUTH0_DOMAIN=tenant.example.invalid",
    "AUTH0_CLIENT_ID=abc",
    `AUTH0_CLIENT_SECRET=${SECRET}`,
    `AUTH0_SECRET=${SECRET}`,
    `APP_BASE_URL=${baseUrl}`,
    "EIDO_OWNER_EMAIL=owner@example.invalid",
  ].join("\n")

/** A Mac where every check passes; each test breaks one thing. */
function machine() {
  const files = new Map<string, string>([
    ["/repo/package.json", JSON.stringify({ engines: { node: ">=24" } })],
    ["/repo/node_modules/.modules.yaml", ""],
    ["/repo/apps/web/.env.local", webEnv()],
    ["/repo/infra/model.lock", lockText],
  ])
  const stats = new Map<string, FileStat>([
    [KEYCHAIN, { isFile: true, mode: 0o100600, size: 1 }],
    [MODEL, { isFile: true, mode: 0o100644, size: MODEL_SIZE }],
  ])
  const commands = new Map<string, RunResult>([
    ["tailscale status --json", ok(statusJson)],
    [`security show-keychain-info ${KEYCHAIN}`, ok()],
    [
      `${LLAMA_BIN} --version`,
      ok("", "version: 0.5.0-dev (build 11149, commit d2e54583c)"),
    ],
  ])
  const listeners = new Map<number, string>()
  const groups = new Map<number, number>()
  const health = {
    status: 200 as number | undefined,
    /** The small model's server; nothing listens there unless a test says so. */
    small: undefined as number | undefined,
  }
  const calls: string[] = []
  let hashed = 0
  const remote = { main: undefined as string | undefined, asked: 0 }
  const disk = { free: 100 * 1024 ** 3 }
  const netstat = { stdout: "" }
  const readerAsked: string[] = []
  const reader: { reply: ReaderReply } = { reply: { kind: "absent" } }
  const deps: DoctorDeps = {
    platform: "darwin",
    env: {
      EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN,
      EIDO_PUSH_VAPID_SUBJECT: "mailto:owner@example.invalid",
      EIDO_GMAIL_CLIENT_ID: "send.example.invalid",
      EIDO_GMAIL_READ_CLIENT_ID: "read.example.invalid",
    },
    home: "/home/u",
    repoRoot: "/repo",
    nodeVersion: "v24.3.0",
    exec: (command, args) => {
      const line = [command, ...args].join(" ")
      calls.push(line)
      if (command === "lsof") {
        const port = Number(args[1]?.replace("-iTCP:", ""))
        const out = listeners.get(port)
        return Promise.resolve(out === undefined ? missing : ok(out))
      }
      if (command === "netstat") return Promise.resolve(ok(netstat.stdout))
      if (command === "ps") {
        const group = groups.get(Number(args.at(-1)))
        return Promise.resolve(group === undefined ? missing : ok(`${group}\n`))
      }
      const canonical = line.replace(/^tailscale\.exe/, "tailscale")
      return Promise.resolve(
        commands.get(line) ??
          commands.get(canonical) ?? {
            code: 127,
            stdout: "",
            stderr: "not found",
          }
      )
    },
    fetch: (url) =>
      url === "http://127.0.0.1:8082/health" && health.small !== undefined
        ? Promise.resolve(new Response(null, { status: health.small }))
        : url === "http://127.0.0.1:8080/health" && health.status !== undefined
          ? Promise.resolve(new Response(null, { status: health.status }))
          : Promise.reject(new Error("ECONNREFUSED")),
    files: {
      exists: (path) => files.has(path),
      read: (path) => files.get(path),
      stat: (path) => stats.get(path),
      write: (path, text) => files.set(path, text),
    },
    freeBytes: () => disk.free,
    totalMemory: 36 * 1024 ** 3,
    remoteMain: () => {
      remote.asked++
      return Promise.resolve(remote.main)
    },
    sha256: () => {
      hashed++
      return Promise.resolve(MODEL_SHA)
    },
    now: () => 0,
    readerDoctor: (socketPath) => {
      readerAsked.push(socketPath)
      return Promise.resolve(reader.reply)
    },
  }
  return {
    readerAsked,
    reader,
    deps,
    files,
    stats,
    commands,
    listeners,
    groups,
    netstat,
    remote,
    disk,
    health,
    calls,
    hashed: () => hashed,
  }
}

const full = { serve: true, quick: false }

async function only(
  m: ReturnType<typeof machine>,
  id: Check["id"],
  options = full
): Promise<Check[]> {
  return (await runDoctor(m.deps, options)).filter((c) => c.id === id)
}

describe("meetsEngines", () => {
  it("compares major, minor and patch against a >= range", () => {
    expect(meetsEngines("v24.0.0", ">=24")).toBe(true)
    expect(meetsEngines("v23.11.1", ">=24")).toBe(false)
    expect(meetsEngines("v24.1.0", ">=24.2")).toBe(false)
    expect(meetsEngines("v24.2.1", ">=24.2.1")).toBe(true)
    expect(meetsEngines("v24.2.0", "^24")).toBeUndefined()
  })
})

describe("runDoctor", () => {
  it("passes every check on a ready Mac, hashing the model", async () => {
    const m = machine()
    const checks = await runDoctor(m.deps, full)
    // The one optional piece this Mac lacks is the Messages reader.
    expect(
      checks.filter((c) => c.status !== "ok").map((c) => c.summary)
    ).toEqual([NO_READER])
    expect(checks.map((c) => c.id)).toEqual([
      "node",
      "dependencies",
      "tailscale",
      "web-env",
      "keychain",
      "push",
      "llama-pin",
      "llama-health",
      "gmail",
      "disk",
      "stack",
      "update",
      "ports",
      "ports",
      "ports",
      "ports",
    ])
    expect(m.hashed()).toBe(1)
  })

  it("skips the model hash in quick mode and the tailnet with serve off", async () => {
    const m = machine()
    const checks = await runDoctor(m.deps, { serve: false, quick: true })
    expect(m.hashed()).toBe(0)
    expect(checks.map((c) => c.id)).not.toContain("tailscale")
    expect(m.calls).not.toContain("tailscale status --json")
  })

  it("fails an old node with the install fix", async () => {
    const m = machine()
    m.deps.nodeVersion = "v22.9.0"
    expect(await only(m, "node")).toEqual([
      {
        id: "node",
        platforms: ["darwin", "win32", "linux"],
        status: "fail",
        summary: "node v22.9.0 does not meet engines >=24",
        fix: { action: "install-node", text: "brew install node" },
      },
    ])
  })

  it("fails without node_modules", async () => {
    const m = machine()
    m.files.delete("/repo/node_modules/.modules.yaml")
    expect((await only(m, "dependencies"))[0]?.fix).toEqual({
      action: "install-dependencies",
      text: "pnpm install --frozen-lockfile",
    })
  })

  it("fails when Tailscale is not running, not connected, or has no MagicDNS", async () => {
    const m = machine()
    m.commands.set("tailscale status --json", {
      code: 1,
      stdout: "",
      stderr: "failed to connect to local tailscaled",
    })
    expect(await only(m, "tailscale")).toEqual([
      {
        id: "tailscale",
        platforms: ["darwin", "win32", "linux"],
        status: "fail",
        summary:
          "tailscale status failed: failed to connect to local tailscaled",
        fix: { action: "start-tailscale", text: "open -a Tailscale" },
      },
    ])
    m.commands.set(
      "tailscale status --json",
      ok(JSON.stringify({ BackendState: "Stopped" }))
    )
    expect((await only(m, "tailscale"))[0]).toMatchObject({
      summary: "Tailscale is not connected (Stopped)",
      fix: { action: "connect-tailscale", text: "tailscale up" },
    })
    m.commands.set(
      "tailscale status --json",
      ok(JSON.stringify({ BackendState: "Running", Self: {} }))
    )
    expect((await only(m, "tailscale"))[0]?.fix).toEqual({
      action: "enable-magicdns",
      text: "tailscale set --accept-dns=true",
    })
  })

  it("reports ok when AUTH0_DOMAIN is unset and .env.local is missing", async () => {
    const m = machine()
    m.files.delete("/repo/apps/web/.env.local")
    const [check] = await only(m, "web-env")
    expect(check).toEqual({
      id: "web-env",
      platforms: ["darwin", "win32", "linux"],
      status: "ok",
      summary: "passkey sign-in (Auth0 not configured)",
    })
  })

  it("fails a missing .env.local with the copy command when Auth0 is configured", async () => {
    const m = machine()
    m.deps.env = { ...m.deps.env, AUTH0_DOMAIN: "tenant.example.invalid" }
    m.files.delete("/repo/apps/web/.env.local")
    expect((await only(m, "web-env"))[0]?.fix).toEqual({
      action: "create-web-env",
      text: "cp apps/web/.env.example apps/web/.env.local",
    })
  })

  it("names missing .env.local keys and never prints a value", async () => {
    const m = machine()
    m.files.set(
      "/repo/apps/web/.env.local",
      `AUTH0_CLIENT_SECRET=${SECRET}\nAUTH0_SECRET=\nAPP_BASE_URL=https://other.example.invalid`
    )
    const [check] = await only(m, "web-env")
    expect(check).toEqual({
      id: "web-env",
      platforms: ["darwin", "win32", "linux"],
      status: "fail",
      summary:
        "apps/web/.env.local has no value for AUTH0_DOMAIN, AUTH0_CLIENT_ID, AUTH0_SECRET, EIDO_OWNER_EMAIL",
      fix: {
        action: "add-web-env-keys",
        text: "set AUTH0_DOMAIN, AUTH0_CLIENT_ID, AUTH0_SECRET, EIDO_OWNER_EMAIL in apps/web/.env.local (docs/auth0-setup.md)",
      },
    })
  })

  it("fails when APP_BASE_URL lacks the :8443 origin, without printing it", async () => {
    const m = machine()
    m.files.set(
      "/repo/apps/web/.env.local",
      webEnv(`http://localhost:3000,https://${HOST}`)
    )
    const checks = await runDoctor(m.deps, full)
    const check = checks.find((c) => c.id === "web-env")
    expect(check?.fix).toEqual({
      action: "add-base-url",
      text: `add https://${HOST}:8443 to APP_BASE_URL in apps/web/.env.local`,
    })
    const printed = checks.flatMap(formatCheck).join("\n")
    expect(printed).not.toContain(SECRET)
    expect(printed).not.toContain("http://localhost:3000")
  })

  it("fails a missing keychain setting or file with setup as the fix", async () => {
    const m = machine()
    m.stats.delete(KEYCHAIN)
    expect((await only(m, "keychain"))[0]).toMatchObject({
      summary: `no keychain at ${KEYCHAIN}`,
      fix: { action: "run-setup", text: "pnpm stack:setup" },
    })
    m.deps.env = { ...m.deps.env, EIDO_GATE_KEYCHAIN_PATH: "" }
    expect((await only(m, "keychain"))[0]).toMatchObject({
      summary: "EIDO_GATE_KEYCHAIN_PATH is not set",
      fix: { action: "run-setup", text: "pnpm stack:setup" },
    })
  })

  it("fails a keychain that is not a file, has the wrong mode or is locked", async () => {
    const m = machine()
    m.stats.set(KEYCHAIN, { isFile: false, mode: 0o40700, size: 0 })
    expect((await only(m, "keychain"))[0]?.fix?.action).toBe(
      "use-keychain-file"
    )
    m.stats.set(KEYCHAIN, { isFile: true, mode: 0o100644, size: 1 })
    expect((await only(m, "keychain"))[0]).toMatchObject({
      summary: `${KEYCHAIN} has mode 0644, not 0600`,
      fix: { action: "chmod-keychain", text: `chmod 600 '${KEYCHAIN}'` },
    })
    m.stats.set(KEYCHAIN, { isFile: true, mode: 0o100600, size: 1 })
    m.commands.set(`security show-keychain-info ${KEYCHAIN}`, {
      code: 36,
      stdout: "",
      stderr: "User interaction is not allowed.",
    })
    expect((await only(m, "keychain"))[0]).toMatchObject({
      summary: `${KEYCHAIN} is locked or unreadable`,
      fix: {
        action: "unlock-keychain",
        text: `security unlock-keychain '${KEYCHAIN}'`,
      },
    })
  })

  it("warns, not fails, without a VAPID subject or Gmail client ids", async () => {
    const m = machine()
    m.deps.env = { EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN }
    const checks = await runDoctor(m.deps, full)
    expect(checks.filter((c) => c.id === "push" || c.id === "gmail")).toEqual([
      {
        id: "push",
        platforms: ["darwin", "win32", "linux"],
        status: "warn",
        summary: "EIDO_PUSH_VAPID_SUBJECT is not set, so push stays off",
        fix: { action: "run-setup", text: "pnpm stack:setup" },
      },
      {
        id: "gmail",
        platforms: ["darwin", "win32", "linux"],
        status: "warn",
        summary:
          "EIDO_GMAIL_CLIENT_ID and EIDO_GMAIL_READ_CLIENT_ID are not set, so Gmail cannot connect",
        fix: { action: "run-setup", text: "pnpm stack:setup" },
      },
    ])
    expect(checks.filter((c) => c.status === "fail")).toEqual([])
  })

  it("passes Gmail check with EIDO_GOOGLE_CLIENT_ID alone", async () => {
    const m = machine()
    const env: Record<string, string | undefined> = { ...m.deps.env }
    delete env["EIDO_GMAIL_CLIENT_ID"]
    delete env["EIDO_GMAIL_READ_CLIENT_ID"]
    env["EIDO_GOOGLE_CLIENT_ID"] = "google.example.invalid"
    m.deps.env = env
    const gmailCheck = (await only(m, "gmail"))[0]
    expect(gmailCheck).toEqual({
      id: "gmail",
      platforms: ["darwin", "win32", "linux"],
      status: "ok",
      summary: "Google OAuth client id is set",
    })
  })

  it("fails a wrong llama build, a missing model and a wrong hash", async () => {
    const m = machine()
    m.commands.set(
      `${LLAMA_BIN} --version`,
      ok("", "version: 0.5.0-dev (build 9000, commit abcdef123)")
    )
    expect((await only(m, "llama-pin"))[0]).toMatchObject({
      summary:
        "llama-server build mismatch: expected b11149 (d2e54583c), actual b9000 (abcdef123)",
      fix: { action: "install-llama-build" },
    })
    m.commands.set(
      `${LLAMA_BIN} --version`,
      ok("", "version: 0.5.0-dev (build 11149, commit d2e54583c)")
    )
    m.stats.delete(MODEL)
    expect((await only(m, "llama-pin"))[0]?.fix).toEqual({
      action: "download-model",
      text: `curl -L --fail -o '${E4B}' 'https://huggingface.co/google/gemma-4-E4B-it-qat-q4_0-gguf/resolve/4b4a2c1d584be7264f87aac328a1bc739ce81b6c/gemma-4-E4B_q4_0-it.gguf'`,
    })
    const download = {
      action: "download-model",
      text: `curl -L --fail -o '${MODEL}' 'https://huggingface.co/google/gemma-4-26B-A4B-it-qat-q4_0-gguf/resolve/d1c082be9cf3c8a514acf63b8761f4b41935842e/gemma-4-26B_q4_0-it.gguf'`,
    }
    m.stats.set(MODEL, { isFile: true, mode: 0o100644, size: MODEL_SIZE })
    m.deps.sha256 = () => Promise.resolve("0".repeat(64))
    expect((await only(m, "llama-pin"))[0]).toMatchObject({
      summary: `${MODEL}: sha256 mismatch: expected ${MODEL_SHA}, actual ${"0".repeat(64)}`,
      fix: download,
    })
  })

  it("fails a wrong model size in quick mode without hashing", async () => {
    const m = machine()
    m.stats.set(MODEL, { isFile: true, mode: 0o100644, size: 10 })
    const [check] = await only(m, "llama-pin", { serve: true, quick: true })
    expect(check?.summary).toBe(
      `${MODEL}: size mismatch: expected ${MODEL_SIZE} bytes, actual 10`
    )
    expect(check?.startsWithoutIt).toBeUndefined()
    expect(m.hashed()).toBe(0)
  })

  it("fails when llama-server does not answer /health on EIDO_LLAMA_PORT", async () => {
    const m = machine()
    m.health.status = undefined
    expect(await only(m, "llama-health")).toEqual([
      {
        id: "llama-health",
        platforms: ["darwin", "win32", "linux"],
        status: "fail",
        summary: "http://127.0.0.1:8080/health does not answer",
        fix: {
          action: "start-llama",
          text: "pnpm --filter @eido/infra llama install",
        },
        startsWithoutIt: true,
      },
    ])
    m.deps.env = { ...m.deps.env, EIDO_LLAMA_PORT: "8090" }
    m.health.status = 200
    expect((await only(m, "llama-health"))[0]?.summary).toBe(
      "http://127.0.0.1:8090/health does not answer"
    )
  })

  it("checks the active profile: EIDO_LLAMA_MODEL from the env or stack.env, or a user profile", async () => {
    const m = machine()
    const QWEN =
      "/home/u/Library/Application Support/eido-dev/models/Qwen3.6-35B-A3B-UD-Q4_K_M.gguf"
    m.deps.env = { ...m.deps.env, EIDO_LLAMA_MODEL: "qwen3.6-35b-a3b" }
    expect((await only(m, "llama-pin"))[0]).toMatchObject({
      status: "fail",
      summary: `no model file at ${QWEN}`,
      startsWithoutIt: true,
      fix: {
        action: "download-model",
        text: `curl -L --fail -o '${QWEN}' 'https://huggingface.co/unsloth/Qwen3.6-35B-A3B-GGUF/resolve/a483e9e6cbd595906af30beda3187c2663a1118c/Qwen3.6-35B-A3B-UD-Q4_K_M.gguf'`,
      },
    })
    m.stats.set(QWEN, { isFile: true, mode: 0o100644, size: 22134528992 })
    expect(
      (await only(m, "llama-pin", { serve: true, quick: true }))[0]?.summary
    ).toBe("b11149 and profile qwen3.6-35b-a3b match the pin (size only)")

    m.files.set(
      "/home/u/Library/Application Support/eido-dev/profiles.lock",
      [
        "[profile mine]",
        "model: o/r",
        "quantization: Q8_0",
        "path: /blobs/m.gguf",
        "size: 9",
        `sha256: ${"c".repeat(64)}`,
        "",
      ].join("\n")
    )
    m.deps.env = { ...m.deps.env, EIDO_LLAMA_MODEL: "mine" }
    expect((await only(m, "llama-pin"))[0]).toMatchObject({
      summary: "no model file at /blobs/m.gguf",
      fix: {
        action: "fix-settings",
        text: "point profile mine at an existing GGUF, or run: pnpm --filter @eido/infra llama use gemma-4-e4b",
      },
    })
  })

  it("checks the model that runs when none was chosen: the 26B-A4B where its file is, else E4B", async () => {
    const m = machine()
    const quick = { serve: true, quick: true }
    const file = { isFile: true, mode: 0o100644 }
    const pin = async () => (await only(m, "llama-pin", quick))[0]?.summary
    const matches = (id: string) =>
      `b11149 and profile ${id} match the pin (size only)`
    expect(await pin()).toBe(matches("gemma-4-26b-a4b"))
    m.stats.set(E4B, { ...file, size: E4B_SIZE })
    expect(await pin()).toBe(matches("gemma-4-26b-a4b"))

    m.deps.env = { ...m.deps.env, EIDO_LLAMA_MODEL: "gemma-4-e4b" }
    expect(await pin()).toBe(matches("gemma-4-e4b"))
    m.deps.env = { ...m.deps.env, EIDO_LLAMA_MODEL: "" }
    m.stats.delete(MODEL)
    expect(await pin()).toBe(matches("gemma-4-e4b"))
    m.stats.delete(E4B)
    expect(await pin()).toBe(`no model file at ${E4B}`)

    // A chosen 26B-A4B whose file is gone is reported, not replaced.
    m.deps.env = { ...m.deps.env, EIDO_LLAMA_MODEL: "gemma-4-26b-a4b" }
    expect(await pin()).toBe(`no model file at ${MODEL}`)
  })

  it("checks a small model's file and server after the main one's", async () => {
    const m = machine()
    m.deps.env = { ...m.deps.env, EIDO_LLAMA_SMALL_MODEL: "gemma-4-e4b" }
    m.stats.set(E4B, { isFile: true, mode: 0o100644, size: E4B_SIZE })
    m.health.small = 200
    const quick = { serve: true, quick: true }
    expect(
      (await only(m, "llama-pin", quick)).map((c) => [c.status, c.summary])
    ).toEqual([
      ["ok", "b11149 and profile gemma-4-26b-a4b match the pin (size only)"],
      ["ok", "small model: profile gemma-4-e4b matches the pin (size only)"],
    ])
    expect(
      (await only(m, "llama-health")).map((c) => [c.status, c.summary])
    ).toEqual([
      ["ok", "http://127.0.0.1:8080/health answers 200"],
      ["ok", "small model: http://127.0.0.1:8082/health answers 200"],
    ])
  })

  it("only warns when the small model is missing, altered, unknown or stopped", async () => {
    const m = machine()
    m.deps.env = { ...m.deps.env, EIDO_LLAMA_SMALL_MODEL: "gemma-4-e4b" }
    expect((await only(m, "llama-pin"))[1]).toMatchObject({
      status: "warn",
      summary: `small model: no model file at ${E4B}; eido uses the main model instead`,
      fix: {
        text: "pnpm --filter @eido/infra llama fetch --model gemma-4-e4b",
      },
    })
    expect((await only(m, "llama-health"))[1]).toMatchObject({
      status: "warn",
      summary:
        "small model: http://127.0.0.1:8082/health does not answer; eido uses the main model instead",
      fix: { text: "pnpm --filter @eido/infra llama use gemma-4-e4b --small" },
    })

    // The fake hashes every file to the main model's digest, so this one does not match.
    m.stats.set(E4B, { isFile: true, mode: 0o100644, size: E4B_SIZE })
    const altered = (await only(m, "llama-pin"))[1]
    expect(altered?.status).toBe("warn")
    expect(altered?.summary).toContain(`small model: ${E4B}: sha256 mismatch`)

    m.deps.env = { ...m.deps.env, EIDO_LLAMA_SMALL_MODEL: "nope" }
    expect((await only(m, "llama-pin"))[1]).toMatchObject({
      status: "warn",
      fix: { text: "pnpm --filter @eido/infra llama use --small --off" },
    })
    expect(await only(m, "llama-health")).toHaveLength(1)
  })

  it("warns that a small model that cannot run beside the main one is off, with the command that clears it", async () => {
    const m = machine()
    const cases = [
      ["qwen3.6-35b-a3b", "do not fit in memory together"],
      ["gemma-4-e4b", "cannot be both the main and the small model"],
    ] as const
    for (const [main, why] of cases) {
      m.deps.env = {
        ...m.deps.env,
        EIDO_LLAMA_MODEL: main,
        EIDO_LLAMA_SMALL_MODEL: "gemma-4-e4b",
      }
      const check = (await only(m, "llama-health"))[1]
      expect(check).toMatchObject({
        status: "warn",
        fix: { text: "pnpm --filter @eido/infra llama use --small --off" },
      })
      expect(check?.summary).toMatch(
        /^small model: eido uses the main model instead: /
      )
      expect(check?.summary).toContain(why)
    }
  })

  it("does not take the small model for the main one when nothing was chosen and the 26B-A4B is lost", async () => {
    const m = machine()
    m.stats.delete(MODEL)
    m.stats.set(E4B, { isFile: true, mode: 0o100644, size: E4B_SIZE })
    m.deps.env = { ...m.deps.env, EIDO_LLAMA_SMALL_MODEL: "gemma-4-e4b" }
    expect((await only(m, "llama-pin"))[0]?.summary).toBe(
      `no model file at ${MODEL}`
    )
  })

  it("fails an unknown EIDO_LLAMA_MODEL, naming the profiles", async () => {
    const m = machine()
    m.deps.env = { ...m.deps.env, EIDO_LLAMA_MODEL: "nope" }
    expect((await only(m, "llama-pin"))[0]?.summary).toBe(
      'unknown model profile "nope"; the profiles are gemma-4-26b-a4b, qwen3.6-35b-a3b, gpt-oss-20b, gemma-4-e4b'
    )
  })

  it("fails an unreadable model.lock", async () => {
    const m = machine()
    m.files.set("/repo/infra/model.lock", "nope")
    expect((await only(m, "llama-pin"))[0]?.fix).toEqual({
      action: "fix-settings",
      text: "git checkout infra/model.lock",
    })
  })

  it("reports a port held by the running stack as ok, and anything else as a fail", async () => {
    const m = machine()
    m.files.set(
      `${RUN}/gate.pid`,
      JSON.stringify({
        name: "gate",
        pid: 700,
        marker: "src/main.ts",
        mode: "prod",
      })
    )
    m.listeners.set(8791, "p701\ncnode\n")
    m.groups.set(701, 700)
    m.listeners.set(3000, "p5695\ncnode\n")
    m.groups.set(5695, 5695)
    expect((await only(m, "ports")).map((c) => [c.status, c.summary])).toEqual([
      ["warn", NO_READER],
      ["ok", "8791 (gate) is held by the running stack (pid 700)"],
      ["ok", "8789 (core) is free"],
      ["fail", "3000 (web) is in use by pid 5695 (node)"],
    ])
    expect((await only(m, "ports"))[3]?.fix).toEqual({
      action: "free-port",
      text: "kill 5695, or set EIDO_WEB_PORT in stack.env",
    })
  })

  it("reports a stack setting the config refuses", async () => {
    const m = machine()
    m.deps.env = { ...m.deps.env, EIDO_WEB_PORT: "8791" }
    expect((await only(m, "stack-config"))[0]).toMatchObject({
      status: "fail",
      summary:
        "EIDO_WEB_PORT, EIDO_CORE_PORT and EIDO_GATE_PHONE_PORT must differ",
      fix: { action: "fix-settings" },
    })
  })
})

const WIN_HOME = "C:\\Users\\s"
const WIN_LOCAL = "C:\\Users\\s\\AppData\\Local"
const WIN_STACK = `${WIN_LOCAL}\\eido-dev`
const WIN_VAULT = `${WIN_STACK}\\gate\\vault.json`
const WIN_REPO = "C:\\repo"
const WIN_BIN = `${WIN_STACK}\\llama.cpp\\b11149\\llama-server.exe`
const WIN_MODEL = `${WIN_STACK}\\models\\gemma-4-26B_q4_0-it.gguf`

/** The healthy Mac moved to Windows: repo paths, the dev vault, llama-server.exe and netstat. */
function windows() {
  const m = machine()
  m.deps.platform = "win32"
  m.deps.home = WIN_HOME
  m.deps.repoRoot = WIN_REPO
  m.deps.env = {
    LOCALAPPDATA: WIN_LOCAL,
    EIDO_DEV_VAULT: "1",
    EIDO_GATE_VAULT_FILE: WIN_VAULT,
    EIDO_PUSH_VAPID_SUBJECT: "mailto:owner@example.invalid",
    EIDO_GMAIL_CLIENT_ID: "send.example.invalid",
    EIDO_GMAIL_READ_CLIENT_ID: "read.example.invalid",
  }
  for (const [path, text] of [...m.files]) {
    m.files.delete(path)
    m.files.set(
      WIN_REPO + path.slice("/repo".length).replaceAll("/", "\\"),
      text
    )
  }
  m.stats.clear()
  m.stats.set(WIN_MODEL, { isFile: true, mode: 0o100666, size: MODEL_SIZE })
  m.commands.set(
    `${WIN_BIN} --version`,
    ok("", "version: 0.5.0-dev (build 11149, commit d2e54583c)")
  )
  return m
}

const LOGS = "/home/u/Library/Logs/eido-dev"

describe("the running stack", () => {
  const record = (name: string, pid: number) =>
    JSON.stringify({ name, pid, marker: "main.ts", mode: "prod", startedAt: 5 })
  /** Gate and core were started; `ps` answers for the pids in `alive`. */
  const started = (alive: readonly number[]) => {
    const m = machine()
    m.files.set(`${RUN}/gate.pid`, record("gate", 700))
    m.files.set(`${RUN}/core.pid`, record("core", 701))
    for (const pid of alive)
      m.commands.set(`ps -o args= -p ${pid}`, ok("node src/main.ts\n"))
    const { exec } = m.deps
    m.deps.exec = (command, args) =>
      command === "ps" && args.includes("args=")
        ? Promise.resolve(
            m.commands.get([command, ...args].join(" ")) ?? missing
          )
        : exec(command, args)
    return m
  }

  it("fails with what core says is wrong while it runs, and with nothing for a core that is well", async () => {
    const m = started([700, 701])
    const { fetch } = m.deps
    let answer = () =>
      Response.json(
        { error: { code: "gate_unavailable", message: "half updated" } },
        { status: 503 }
      )
    m.deps.fetch = (url) =>
      url === "http://127.0.0.1:8789/healthz"
        ? Promise.resolve(answer())
        : fetch(url)
    const [check] = await only(m, "stack")
    expect(check).toMatchObject({
      status: "fail",
      summary: "half updated",
      fix: { action: "restart-stack", text: "pnpm stack:update" },
    })
    answer = () => Response.json({ ok: true })
    expect((await only(m, "stack"))[0]?.status).toBe("ok")
    answer = () => new Response("busy", { status: 503 })
    expect((await only(m, "stack"))[0]?.status).toBe("ok")
  })

  it("fails with what stopped when a pid file is there and its process is gone", async () => {
    const [check] = await only(started([700]), "stack")
    expect(check).toMatchObject({
      status: "fail",
      summary: `core stopped unexpectedly; see ${LOGS}/core.log`,
      fix: { action: "restart-stack", text: "pnpm stack:update" },
    })
    expect((await only(started([]), "stack"))[0]?.summary).toBe(
      `gate, core stopped unexpectedly; see ${LOGS}/gate.log, ${LOGS}/core.log`
    )
    expect((await only(started([700, 701]), "stack"))[0]).toMatchObject({
      status: "ok",
      summary: "gate, core running",
    })
  })

  it("does not take another program that has the pid for the stack", async () => {
    const m = started([700, 701])
    m.commands.set("ps -o args= -p 701", ok("/usr/libexec/other\n"))
    expect((await only(m, "stack"))[0]?.summary).toBe(
      `core stopped unexpectedly; see ${LOGS}/core.log`
    )
  })

  it("says that eido keeps trying while a restart is owed", async () => {
    const m = started([700])
    m.files.set(
      `${RUN}/heal.json`,
      JSON.stringify({ attempts: 2, at: 0, pending: true })
    )
    expect((await only(m, "stack"))[0]?.summary).toBe(
      `core stopped unexpectedly; see ${LOGS}/core.log; eido keeps trying to start it by itself`
    )
  })

  it("names why the last start failed, and passes a stack stopped on purpose", async () => {
    const m = machine()
    expect((await only(m, "stack"))[0]?.status).toBe("ok")
    m.files.set(`${RUN}/start-failed`, "web exited with code 1\n")
    expect((await only(m, "stack"))[0]).toMatchObject({
      status: "fail",
      summary: "the last start failed: web exited with code 1",
    })
  })
})

describe("the relay, free space and a waiting update", () => {
  const relayed = (status: number | undefined) => {
    const m = machine()
    m.deps.env = {
      ...m.deps.env,
      EIDO_ASSISTANT_RELAY_URL: "http://127.0.0.1:23917",
    }
    const { fetch } = m.deps
    m.deps.fetch = (url) =>
      url === "http://127.0.0.1:23917/agent/poll" && status !== undefined
        ? Promise.resolve(new Response(null, { status }))
        : fetch(url)
    return m
  }

  it("takes the relay's 401 for up, and anything else for down", async () => {
    expect((await only(relayed(401), "relay"))[0]?.status).toBe("ok")
    expect((await only(relayed(undefined), "relay"))[0]).toMatchObject({
      status: "fail",
      summary:
        "Claude cannot reach eido: the relay does not answer on http://127.0.0.1:23917",
      fix: { action: "check-relay" },
    })
    expect((await only(relayed(404), "relay"))[0]?.summary).toBe(
      "Claude cannot reach eido: what answers on http://127.0.0.1:23917 is not the relay (status 404)"
    )
  })

  it("does not ask for a relay that is not set", async () => {
    expect(await only(machine(), "relay")).toEqual([])
  })

  it("warns below 5 GB free", async () => {
    const m = machine()
    m.disk.free = 5 * 1024 ** 3
    expect((await only(m, "disk"))[0]?.status).toBe("ok")
    m.disk.free = 1.5 * 1024 ** 3
    expect((await only(m, "disk"))[0]).toMatchObject({
      status: "warn",
      summary:
        "the disk is nearly full (1.5 GB free), and eido cannot save anything once it is",
      fix: { action: "free-disk" },
    })
  })

  it("warns about an update, with the command as the fix", async () => {
    const m = machine()
    m.commands.set("git -C /repo rev-parse HEAD", ok(`${"a".repeat(40)}\n`))
    m.commands.set("git -C /repo rev-parse --abbrev-ref HEAD", ok("main\n"))
    m.remote.main = "b".repeat(40)
    // GitHub is asked only when the owner turned it on.
    expect((await only(m, "update"))[0]?.status).toBe("ok")
    expect(m.remote.asked).toBe(0)
    m.deps.env = { ...m.deps.env, EIDO_UPDATE_CHECK: "1" }
    expect((await only(m, "update"))[0]).toMatchObject({
      status: "warn",
      fix: {
        action: "update-stack",
        text: "cd '/repo' && git pull && pnpm stack:update",
      },
    })
  })

  it("leaves them all out of the checks before a start, so none can hold it up", async () => {
    const m = relayed(undefined)
    m.disk.free = 0
    m.files.set(`${RUN}/start-failed`, "web exited with code 1\n")
    const checks = await runDoctor(m.deps, { ...full, starting: true })
    expect(checks.filter((c) => c.status === "fail")).toEqual([])
    expect(checks.map((c) => c.id)).not.toContain("update")
    expect(m.remote.asked).toBe(0)
  })
})

describe("nextCommand", () => {
  const check = (
    id: Check["id"],
    status: Check["status"],
    more: Partial<Check> = {}
  ): Check => ({
    id,
    status,
    platforms: ["darwin"],
    summary: id,
    fix: { action: "run-setup", text: `fix ${id}` },
    ...more,
  })
  const optional = { startsWithoutIt: true } as const

  it("gives what stops a start first, then a stack that is down, then the rest", () => {
    const llama = check("llama-health", "fail", optional)
    const stack = check("stack", "fail", optional)
    const update = check("update", "warn")
    expect(
      nextCommand([llama, stack, check("tailscale", "fail"), update])
    ).toBe("fix tailscale")
    expect(nextCommand([llama, update, stack])).toBe("fix stack")
    expect(nextCommand([update, llama])).toBe("fix llama-health")
  })

  it("gives a waiting update with no failure, and nothing for other warnings", () => {
    expect(nextCommand([check("push", "warn"), check("update", "warn")])).toBe(
      "fix update"
    )
    expect(
      nextCommand([check("push", "warn"), check("update", "ok")])
    ).toBeUndefined()
  })
})

describe("runDoctor on Windows", () => {
  it("runs the vault and settings notes instead of the keychain, with no failures", async () => {
    const m = windows()
    const checks = await runDoctor(m.deps, full)
    expect(checks.filter((c) => c.status === "fail")).toEqual([])
    expect(checks.map((c) => c.id)).toEqual([
      "node",
      "dependencies",
      "settings",
      "tailscale",
      "web-env",
      "vault",
      "push",
      "llama-pin",
      "llama-health",
      "gmail",
      "disk",
      "stack",
      "update",
      "ports",
      "ports",
      "ports",
    ])
    expect(m.calls.some((line) => line.startsWith("security"))).toBe(false)
    expect(m.calls).toContain("netstat -ano -p TCP")
    expect(m.calls.some((line) => line.startsWith("lsof"))).toBe(false)
  })

  it("warns that stack.env permissions are not checked, citing ADR 0013", async () => {
    expect(await only(windows(), "settings")).toEqual([
      {
        id: "settings",
        platforms: ["win32"],
        status: "warn",
        summary:
          "stack.env permissions are not checked on Windows; no ACL check is built (ADR 0013)",
      },
    ])
  })

  it("accepts the dev file vault with an ADR 0013 warning, and fails with no vault", async () => {
    const m = windows()
    expect(await only(m, "vault")).toEqual([
      {
        id: "vault",
        platforms: ["win32", "linux"],
        status: "warn",
        summary: `development file vault at ${WIN_VAULT}; there is no production vault off macOS (ADR 0013)`,
      },
    ])
    m.deps.env = { ...m.deps.env, EIDO_DEV_VAULT: "" }
    expect((await only(m, "vault"))[0]).toMatchObject({
      status: "fail",
      summary: "no gate vault: set EIDO_DEV_VAULT=1 with EIDO_GATE_VAULT_FILE",
      fix: { action: "run-setup", text: "pnpm stack:setup" },
    })
  })

  it("gives Windows fixes for node, Tailscale and .env.local", async () => {
    const m = windows()
    m.deps.nodeVersion = "v22.9.0"
    m.deps.env = { ...m.deps.env, AUTH0_DOMAIN: "tenant.example.invalid" }
    m.commands.set("tailscale status --json", {
      code: 1,
      stdout: "",
      stderr: "not running",
    })
    m.files.delete(`${WIN_REPO}\\apps\\web\\.env.local`)
    const fixes = (await runDoctor(m.deps, full))
      .filter((c) => c.status === "fail")
      .map((c) => [c.id, c.fix?.text])
    expect(fixes).toEqual(
      expect.arrayContaining([
        ["node", "winget install OpenJS.NodeJS"],
        ["tailscale", "Start-Service Tailscale"],
        ["web-env", "copy apps\\web\\.env.example apps\\web\\.env.local"],
      ])
    )
  })

  it("finds llama-server.exe under the stack dir and quotes fixes for Windows", async () => {
    const m = windows()
    m.commands.delete(`${WIN_BIN} --version`)
    expect((await only(m, "llama-pin"))[0]?.fix?.text).toBe(
      `install llama.cpp b11149 at ${WIN_BIN}: infra/llama-server.md, "Install the build and a model"`
    )
    m.commands.set(
      `${WIN_BIN} --version`,
      ok("", "version: 0.5.0-dev (build 11149, commit d2e54583c)")
    )
    expect((await only(m, "llama-pin"))[0]).toMatchObject({
      status: "ok",
      summary: "b11149 and profile gemma-4-26b-a4b match the pin",
    })
    m.stats.clear()
    const missing = `${WIN_STACK}\\models\\gemma-4-E4B_q4_0-it.gguf`
    expect((await only(m, "llama-pin"))[0]?.fix?.text).toMatch(
      new RegExp(
        `^curl\\.exe -L --fail -o "${missing.replaceAll("\\", "\\\\")}" "https://`
      )
    )
  })

  it("gives llama start as the start fix", async () => {
    const m = windows()
    m.health.status = undefined
    expect((await only(m, "llama-health"))[0]?.fix?.text).toBe(
      "pnpm --filter @eido/infra llama start"
    )
  })

  it("honours EIDO_LLAMA_SERVER_BIN and EIDO_MODEL_DIR", async () => {
    const m = windows()
    m.deps.env = {
      ...m.deps.env,
      EIDO_LLAMA_SERVER_BIN: "D:\\llama\\llama-server.exe",
      EIDO_MODEL_DIR: "D:\\models",
    }
    m.stats.clear()
    await only(m, "llama-pin")
    expect(m.calls).toContain("D:\\llama\\llama-server.exe --version")
  })

  it("matches a port's listener pid against the pid file and fixes with taskkill", async () => {
    const m = windows()
    m.files.set(
      `${WIN_STACK}\\run\\gate.pid`,
      JSON.stringify({
        name: "gate",
        pid: 700,
        marker: "src/main.ts",
        mode: "prod",
      })
    )
    m.netstat.stdout = [
      "  TCP    127.0.0.1:8791    0.0.0.0:0    LISTENING    700",
      "  TCP    0.0.0.0:3000      0.0.0.0:0    LISTENING    4120",
    ].join("\r\n")
    const ports = await only(m, "ports")
    expect(ports.map((c) => [c.status, c.summary])).toEqual([
      ["ok", "8791 (gate) is held by the running stack (pid 700)"],
      ["ok", "8789 (core) is free"],
      ["fail", "3000 (web) is in use by pid 4120"],
    ])
    expect(ports[2]?.fix?.text).toBe(
      "taskkill /PID 4120, or set EIDO_WEB_PORT in stack.env"
    )
  })
})

describe("runDoctor on Linux", () => {
  it("starts tailscaled with systemctl, gives llama start as the health fix and keeps POSIX paths", async () => {
    const m = machine()
    m.deps.platform = "linux"
    m.deps.env = {
      EIDO_DEV_VAULT: "1",
      EIDO_GATE_VAULT_FILE: "/home/u/.local/share/eido-dev/gate/vault.json",
    }
    m.health.status = undefined
    m.commands.set("tailscale status --json", {
      code: 1,
      stdout: "",
      stderr: "down",
    })
    const checks = await runDoctor(m.deps, full)
    expect(checks.find((c) => c.id === "tailscale")?.fix?.text).toBe(
      "sudo systemctl start tailscaled"
    )
    expect(checks.find((c) => c.id === "llama-health")?.fix?.text).toBe(
      "pnpm --filter @eido/infra llama start"
    )
    expect(checks.map((c) => c.id)).not.toContain("settings")
    expect(checks.find((c) => c.id === "vault")?.status).toBe("warn")
    expect(m.calls).toContain(
      "/home/u/.local/share/eido-dev/llama.cpp/b11149/llama-server --version"
    )
  })
})

describe("quote and defaultVaultFile", () => {
  it("quotes for POSIX shells and for Windows", () => {
    expect(quote("it's")).toBe(`'it'\\''s'`)
    expect(quote('a "b"', "win32")).toBe('"a ""b"""')
  })

  it("puts the dev vault under the platform's stack dir", () => {
    expect(
      defaultVaultFile("win32", { LOCALAPPDATA: WIN_LOCAL }, WIN_HOME)
    ).toBe(WIN_VAULT)
  })
})

describe("formatCheck", () => {
  it("prints the status and summary, and the fix under a warn or fail", () => {
    expect(
      formatCheck({
        id: "push",
        platforms: ["darwin"],
        status: "warn",
        summary: "off",
        fix: { action: "run-setup", text: "pnpm stack:setup" },
      })
    ).toEqual(["WARN push: off", "     fix: pnpm stack:setup"])
    expect(
      formatCheck({
        id: "vault",
        platforms: ["win32"],
        status: "warn",
        summary: "dev vault",
      })
    ).toEqual(["WARN vault: dev vault"])
    expect(
      formatCheck({
        id: "node",
        platforms: ["darwin"],
        status: "ok",
        summary: "v24",
      })
    ).toEqual(["OK   node: v24"])
  })
})

describe("the gate's data volume (#932)", () => {
  const STACK = "/home/u/Library/Application Support/eido-dev"
  const GATE = `${STACK}/gate`
  const DF = (device: string, mountPoint: string) =>
    `Filesystem   512-blocks       Used Available Capacity  Mounted on\n${device} 1942700360 1702897256 184219608    91%    ${mountPoint}\n`
  const MOUNT = (device: string, mountPoint: string, options: string) =>
    `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)\n${device} on ${mountPoint} (${options})\n`

  /** The ready Mac with a file helper set, `df` and `mount` answering for the gate's data dir. */
  function withHelper(device: string, mountPoint: string, options: string) {
    const m = machine()
    m.deps.env = {
      ...m.deps.env,
      EIDO_FILE_HELPER_PATH: "/opt/eido/file-helper",
    }
    m.files.set(STACK, "")
    m.commands.set(`df -P ${STACK}`, ok(DF(device, mountPoint)))
    m.commands.set("mount", ok(MOUNT(device, mountPoint, options)))
    return m
  }

  it("passes on a local volume that honours ownership, checking the nearest existing directory", async () => {
    const m = withHelper(
      "/dev/disk3s5",
      "/System/Volumes/Data",
      "apfs, local, journaled, nobrowse"
    )
    const [check] = await only(m, "gate-volume")
    expect(check).toMatchObject({
      status: "ok",
      summary: `${GATE} is on /System/Volumes/Data, local and honouring ownership`,
    })
    // The gate directory does not exist yet: `df` was asked about the stack directory.
    expect(m.calls).toContain(`df -P ${STACK}`)
  })

  it("fails on a volume that ignores ownership, with a mount point that holds spaces and ' on '", async () => {
    const m = withHelper(
      "/dev/disk4s1",
      "/Volumes/Work on Disk",
      "hfs, local, nodev, nosuid, noowners, quarantine, mounted by u"
    )
    m.files.set(GATE, "")
    m.commands.set(
      `df -P ${GATE}`,
      ok(DF("/dev/disk4s1", "/Volumes/Work on Disk"))
    )
    const [check] = await only(m, "gate-volume")
    expect(check).toMatchObject({
      status: "fail",
      summary: `${GATE} is on /Volumes/Work on Disk, which ignores ownership (noowners)`,
      fix: { action: "move-gate-data" },
    })
  })

  it("fails on a volume that is not local or is mounted noexec", async () => {
    const network = await only(
      withHelper(
        "//u@nas/share",
        "/Volumes/share",
        "smbfs, nodev, nosuid, mounted by u"
      ),
      "gate-volume"
    )
    expect(network[0]?.summary).toContain("is not a local volume")
    const noexec = await only(
      withHelper(
        "/dev/disk5s1",
        "/Volumes/Tools",
        "apfs, local, noexec, journaled"
      ),
      "gate-volume"
    )
    expect(noexec[0]?.summary).toContain("is mounted noexec")
  })

  it("fails when the volume's mount line cannot be found", async () => {
    const m = withHelper("/dev/disk3s5", "/System/Volumes/Data", "apfs, local")
    m.commands.set("mount", ok("/dev/disk9s9 on /elsewhere (apfs, local)\n"))
    const [check] = await only(m, "gate-volume")
    expect(check).toMatchObject({
      status: "fail",
      summary: `could not read the mount options of the volume holding ${GATE}`,
    })
  })

  it("is not asked without a file helper, and not on the split plane", async () => {
    const plain = machine()
    expect(await only(plain, "gate-volume")).toEqual([])
    expect(plain.calls.some((line) => line.startsWith("df"))).toBe(false)
  })
})

describe("the messages reader (#1147)", () => {
  const SOCKET = `${RUN}/messages-reader/reader.sock`
  const PLIST = "/home/u/Library/LaunchAgents/com.eido.messages.reader.plist"
  const counts = { chats: 12, messages: 3456, handles: 7, attachments: 89 }
  const answer = (result: unknown): ReaderReply => ({
    kind: "reply",
    body: { ok: true, result },
  })
  const refusal = (code: string): ReaderReply => ({
    kind: "reply",
    body: { ok: false, code },
  })

  async function readerCheck(
    reply: ReaderReply,
    over: {
      installed?: boolean
      plane?: string
      platform?: "darwin" | "linux"
    } = {}
  ) {
    const m = machine()
    m.deps.env = {
      ...m.deps.env,
      EIDO_STACK_PLANE: over.plane ?? "split",
    }
    m.deps.platform = over.platform ?? "darwin"
    if (over.installed === true) m.files.set(PLIST, "")
    m.reader.reply = reply
    const checks = (await runDoctor(m.deps, full)).filter((c) =>
      c.summary.startsWith("messages reader:")
    )
    return { m, checks, check: checks[0] }
  }

  it("asks the reader's socket under the owner's stack run dir", async () => {
    const { m } = await readerCheck(answer({ fullDiskAccess: true, counts }))
    expect(m.readerAsked).toEqual([SOCKET])
  })

  it("reports the four row counts and the names when the reader can read chat.db, and nothing else", async () => {
    const { checks } = await readerCheck(
      answer({ fullDiskAccess: true, counts, contacts: "granted" })
    )
    expect(checks).toEqual([
      {
        id: "ports",
        status: "ok",
        summary:
          "messages reader: ok; 12 chats, 3456 messages, 7 handles, 89 attachments; names from Contacts",
        platforms: ["darwin"],
      },
    ])
  })

  it.each([
    ["denied", "single", "Privacy & Security > Contacts"],
    ["not_asked", "single", "run pnpm install:messages-reader to allow"],
    ["not_asked", "split", "in the app's Messages setup"],
    [undefined, "single", "older than this checkout; run pnpm install"],
    [undefined, "split", "older than this checkout; run the plane plan"],
  ])(
    "stays ok without names when Contacts is %s (%s)",
    async (contacts, plane, text) => {
      const { check } = await readerCheck(
        answer({
          fullDiskAccess: true,
          counts,
          ...(contacts === undefined ? {} : { contacts }),
        }),
        { plane }
      )
      expect(check?.status).toBe("ok")
      expect(check?.summary).toContain("(optional)")
      expect(check?.summary).toContain(text)
    }
  )

  it("only warns when it was never installed, since reading Messages is opt in", async () => {
    const { check } = await readerCheck({ kind: "absent" })
    expect(check).toMatchObject({ status: "warn" })
    expect(check?.summary).toContain("not installed (optional)")
    expect(check?.summary).toContain("--messages-reader")
  })

  it("fails an installed agent whose socket is missing, without stopping the stack", async () => {
    const { check } = await readerCheck({ kind: "absent" }, { installed: true })
    expect(check).toMatchObject({ status: "fail", startsWithoutIt: true })
    expect(check?.summary).toContain("not running")
  })

  it("fails when the socket has nothing listening", async () => {
    const { check } = await readerCheck({
      kind: "down",
      detail: "ECONNREFUSED",
    })
    expect(check).toMatchObject({ status: "fail", startsWithoutIt: true })
    expect(check?.summary).toContain("not running")
  })

  it("fails when the socket refuses this account, pointing at the plan", async () => {
    const { check } = await readerCheck({ kind: "denied" })
    expect(check?.status).toBe("fail")
    expect(check?.summary).toContain("refused this account")
  })

  it("fails on bytes that are not a reader reply", async () => {
    const { check } = await readerCheck({ kind: "malformed" })
    expect(check?.status).toBe("fail")
    expect(check?.summary).toContain("not a reader reply")
  })

  it("tells the owner to grant Full Disk Access to the installed binary when the reader says so", async () => {
    const { check } = await readerCheck(refusal("no_full_disk_access"))
    expect(check).toMatchObject({ status: "fail", startsWithoutIt: true })
    expect(check?.summary).toContain("no Full Disk Access")
    expect(check?.summary).toContain(
      "Privacy & Security > Full Disk Access, add and enable eido-messages-reader (/Library/Application Support/Eido/messages-reader/eido-messages-reader)"
    )
  })

  it("gives the same advice when the doctor answer itself says no access", async () => {
    const { check } = await readerCheck(
      answer({ fullDiskAccess: false, counts: null })
    )
    expect(check?.status).toBe("fail")
    expect(check?.summary).toContain("no Full Disk Access")
  })

  it("names a schema mismatch when chat.db has a layout the reader does not know", async () => {
    const { check } = await readerCheck(refusal("schema_mismatch"))
    expect(check?.status).toBe("fail")
    expect(check?.summary).toContain("schema mismatch: chat.db")
  })

  it("names the code of any other refusal", async () => {
    const { check } = await readerCheck(refusal("not_permitted"))
    expect(check?.summary).toContain(
      "refused the doctor request (not_permitted)"
    )
  })

  it("fails an envelope that does not match the contract", async () => {
    const { check } = await readerCheck({
      kind: "reply",
      body: { ok: "yes" },
    })
    expect(check?.status).toBe("fail")
    expect(check?.summary).toContain("does not match the reader contract")
  })

  it("fails a doctor result that does not match the contract", async () => {
    const { check } = await readerCheck(answer({ fullDiskAccess: true }))
    expect(check?.status).toBe("fail")
    expect(check?.summary).toContain("schema mismatch: its doctor answer")
  })

  it("fails access without counts, since the reader then read nothing", async () => {
    const { check } = await readerCheck(
      answer({ fullDiskAccess: true, counts: null })
    )
    expect(check?.status).toBe("fail")
    expect(check?.summary).toContain("no row counts")
  })

  it("prints nothing from the answer beyond the counts", async () => {
    const { check } = await readerCheck(
      answer({
        fullDiskAccess: true,
        counts,
        handle: "someone@example.invalid",
        text: "synthetic message body",
      })
    )
    expect(check?.summary).not.toContain("example.invalid")
    expect(check?.summary).not.toContain("synthetic")
  })

  it.each([
    ["never installed", { kind: "absent" }, false, "warn"],
    ["stopped", { kind: "absent" }, true, "fail"],
    ["refusing this account", { kind: "denied" }, true, "fail"],
    ["without access", refusal("no_full_disk_access"), true, "fail"],
  ] as const)(
    "names the install command on the login stack when the reader is %s",
    async (_name, reply, installed, status) => {
      const { check } = await readerCheck(reply, {
        plane: "single",
        installed,
      })
      expect(check?.status).toBe(status)
      expect(check?.summary).toContain("pnpm install:messages-reader")
      expect(check?.summary).not.toContain("plane plan")
    }
  )

  it("names the login stack's own copy of the binary for the grant", async () => {
    const { check } = await readerCheck(refusal("no_full_disk_access"), {
      plane: "single",
    })
    expect(check?.summary).toContain(
      "(/home/u/Library/Application Support/eido-dev/messages-reader/eido-messages-reader)"
    )
  })

  it("is not asked off macOS", async () => {
    const linux = await readerCheck(answer({ fullDiskAccess: true, counts }), {
      platform: "linux",
    })
    expect(linux.checks).toEqual([])
    expect(linux.m.readerAsked).toEqual([])
  })
})
