import { spawn, spawnSync } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { once } from "node:events"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { afterEach, expect, test } from "vitest"
import { validateGateAppleResponse } from "@eido/schemas"
import { createSessionBridge } from "../session-bridge/client"
import { socketDir } from "../session-bridge/fake-session-bridge.test-support"
import { AppleError, createAppleRunner } from "./runner"

// The gate against the release Helper running as its own agent (#1263, ADR 0020), as launchd
// runs it: `eido-helper --eventkit-agent --socket <abs>`. CI's macOS job sets EIDO_EVENTKIT_HELPER
// after the release build; elsewhere these tests are skipped. No grant exists on a CI runner and
// nothing here asks for one.

const path = process.env["EIDO_EVENTKIT_HELPER"]
const native = process.platform !== "darwin" || path === undefined
const uid = process.getuid?.() ?? 0

type Agent = { child: ChildProcess; socket: string; exited: Promise<unknown[]> }
const agents: Agent[] = []
const cleanups: (() => void)[] = []
afterEach(async () => {
  for (const agent of agents.splice(0)) {
    if (agent.child.exitCode === null && agent.child.signalCode === null) {
      agent.child.kill("SIGKILL")
      await agent.exited
    }
  }
  for (const cleanup of cleanups.splice(0)) cleanup()
})

/** Starts the release Helper's agent on a socket in a private temp directory and waits for it. */
async function startAgent(helper: string): Promise<Agent> {
  const { dir, remove } = socketDir()
  cleanups.push(remove)
  const socket = join(dir, "helper.sock")
  const child = spawn(
    helper,
    [
      "--eventkit-agent",
      "--socket",
      socket,
      "--idempotency-dir",
      join(dir, "journal"),
    ],
    {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
      stdio: "ignore",
    }
  )
  const agent = { child, socket, exited: once(child, "exit") }
  agents.push(agent)
  const deadline = Date.now() + 10_000
  while (!existsSync(socket)) {
    if (child.exitCode !== null) throw new Error("the agent exited at start")
    if (Date.now() > deadline) throw new Error("the agent made no socket")
    await delay(25)
  }
  return agent
}

const pin = (helper: string) =>
  createHash("sha256").update(readFileSync(helper)).digest("hex")

test.skipIf(native)(
  "a Helper started without a mode refuses and exits without reading a request",
  () => {
    if (path === undefined) throw new Error("native Helper path required")
    const child = spawnSync(path, [], {
      input: JSON.stringify({ operation: "list_calendars", args: {} }),
      encoding: "utf8",
      timeout: 5_000,
      env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
    })
    expect(child.status).toBe(1)
    const parsed: unknown = JSON.parse(child.stdout)
    expect(validateGateAppleResponse(parsed)).toEqual({
      ok: true,
      value: { ok: false, code: "invalid_request" },
    })
  },
  30_000
)

test.skipIf(native)(
  "the agent reports the build it was started from and refuses an unknown operation",
  async () => {
    if (path === undefined) throw new Error("native Helper path required")
    const agent = await startAgent(path)
    const bridge = createSessionBridge(agent.socket, uid)
    const limits = { timeoutMs: 20_000, maxResponseBytes: 1024 * 1024 }
    expect(await bridge.call({ op: "status" }, limits)).toEqual({
      ok: true,
      result: { buildSha256: pin(path) },
    })
    const refused = await bridge.call(
      {
        op: "eventkit",
        request: { operation: "delete_event", args: { id: "synthetic-only" } },
      },
      limits
    )
    expect(validateGateAppleResponse(refused)).toEqual({
      ok: true,
      value: { ok: false, code: "invalid_request" },
    })
  },
  30_000
)

test.skipIf(native)(
  "a gate read through the pinned runner is permission_denied without a grant, and SIGTERM ends the agent",
  async () => {
    if (path === undefined) throw new Error("native Helper path required")
    const agent = await startAgent(path)
    const run = createAppleRunner(
      { path, sha256: pin(path) },
      { bridge: createSessionBridge(agent.socket, uid) }
    )
    await expect(
      run({ operation: "list_calendars", args: {} })
    ).rejects.toEqual(new AppleError("permission_denied"))
    agent.child.kill("SIGTERM")
    const [code] = await agent.exited
    expect(code).toBe(0)
  },
  30_000
)
