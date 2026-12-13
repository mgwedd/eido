import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"
import { createSessionBridge } from "../session-bridge/client"
import {
  socketDir,
  startFakeSessionBridge,
  statusAnswer,
} from "../session-bridge/fake-session-bridge.test-support"
import type { FakeAnswer } from "../session-bridge/fake-session-bridge.test-support"
import { eventKitAgentConfig } from "./helper-agent-config"
import { APPLE_MAX_CONCURRENT, createAppleRunner } from "./runner"

// The gate's path to the Eido Helper's own LaunchAgent (#1263): the socket setting read at
// start, the per-connect trust check, then the pinned runner, against a fake agent on a real
// Unix socket in a private temp directory. No Helper process is started.

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const BYTES = "synthetic eido-helper build\n"
// The pin the gate holds and the hash an agent started from the same bytes reports.
const PIN = createHash("sha256").update(BYTES).digest("hex")
const request = { operation: "list_calendars", args: {} } as const

function helperFile(bytes = BYTES): { path: string; sha256: string } {
  const dir = mkdtempSync(join(tmpdir(), "eido-agent-helper-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "eido-helper")
  writeFileSync(path, bytes, { mode: 0o700 })
  return { path, sha256: PIN }
}

/** The agent's socket path in a private directory, as the stack lays it out. */
function agentSocketPath(): string {
  const { dir, remove } = socketDir()
  cleanups.push(remove)
  return join(dir, "helper.sock")
}

/** A runner wired the way `main.ts` wires it on the login stack. */
function runnerFor(socketPath: string, timeoutMs?: number) {
  const config = eventKitAgentConfig({
    EIDO_EVENTKIT_HELPER_SOCKET: socketPath,
  })
  if (config.eventKitAgent === undefined)
    throw new Error("the agent socket was not read")
  const bridge = createSessionBridge(
    config.eventKitAgent.socketPath,
    config.eventKitAgent.ownerUid
  )
  return createAppleRunner(helperFile(), {
    platform: "darwin",
    bridge,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  })
}

const isStatus = (sent: unknown): boolean =>
  typeof sent === "object" &&
  sent !== null &&
  "op" in sent &&
  sent.op === "status"

async function agent(
  socketPath: string,
  answer: (sent: unknown) => FakeAnswer,
  build = PIN
) {
  const fake = await startFakeSessionBridge(
    (sent) => (isStatus(sent) ? { json: statusAnswer(build) } : answer(sent)),
    socketPath
  )
  cleanups.push(fake.close)
  return fake
}

const macTest = process.platform === "darwin" ? test : test.skip

describe("EventKit through the Helper's own LaunchAgent", () => {
  macTest("answers a read through the agent's socket", async () => {
    const socketPath = agentSocketPath()
    const run = runnerFor(socketPath)
    const fake = await agent(socketPath, () => ({
      json: { ok: true, result: { calendars: [] } },
    }))
    await expect(run(request)).resolves.toEqual({ calendars: [] })
    expect(fake.requests).toEqual([
      { op: "status" },
      { op: "eventkit", request },
    ])
  })

  macTest("an agent that is not running is session_unavailable", async () => {
    const run = runnerFor(agentSocketPath())
    await expect(run(request)).rejects.toMatchObject({
      code: "session_unavailable",
    })
  })

  macTest(
    "the agent's permission_denied reaches the caller as that code",
    async () => {
      const socketPath = agentSocketPath()
      const run = runnerFor(socketPath)
      await agent(socketPath, () => ({
        json: { ok: false, code: "permission_denied" },
      }))
      await expect(run(request)).rejects.toMatchObject({
        code: "permission_denied",
      })
    }
  )

  macTest(
    "an agent that stops answering is unavailable at the deadline",
    async () => {
      const socketPath = agentSocketPath()
      const run = runnerFor(socketPath, 200)
      await agent(socketPath, () => ({ hang: true }))
      await expect(run(request)).rejects.toMatchObject({ code: "unavailable" })
    },
    30_000
  )

  macTest(
    "the agent's own timeout is unavailable with an unknown outcome",
    async () => {
      const socketPath = agentSocketPath()
      const run = runnerFor(socketPath)
      await agent(socketPath, () => ({ json: { ok: false, code: "timeout" } }))
      const refused: unknown = await run(request).catch((e: unknown) => e)
      expect(refused).toMatchObject({
        code: "unavailable",
        cause: { name: "SessionBridgeOutcomeUnknownError" },
      })
    }
  )

  macTest(
    `refuses a call beyond ${APPLE_MAX_CONCURRENT} at once without reaching the agent`,
    async () => {
      const socketPath = agentSocketPath()
      const run = runnerFor(socketPath)
      const fake = await agent(socketPath, () => ({ hang: true }))
      const held = Array.from({ length: APPLE_MAX_CONCURRENT }, () =>
        run(request).catch(() => undefined)
      )
      await vi.waitFor(() =>
        expect(fake.requests.filter((sent) => !isStatus(sent))).toHaveLength(
          APPLE_MAX_CONCURRENT
        )
      )
      await expect(run(request)).rejects.toMatchObject({ code: "unavailable" })
      expect(fake.connections()).toBe(2 * APPLE_MAX_CONCURRENT)
      await fake.close()
      await Promise.all(held)
    },
    30_000
  )

  macTest(
    "refuses an agent that reports another build than the pin",
    async () => {
      const socketPath = agentSocketPath()
      const run = runnerFor(socketPath)
      const fake = await agent(
        socketPath,
        () => ({ json: { ok: true, result: { calendars: [] } } }),
        "0".repeat(64)
      )
      await expect(run(request)).rejects.toMatchObject({ code: "unavailable" })
      expect(fake.requests).toEqual([{ op: "status" }])
    }
  )

  macTest(
    "refuses an installed Helper whose bytes miss the pin before calling the agent",
    async () => {
      const socketPath = agentSocketPath()
      const fake = await agent(socketPath, () => ({
        json: { ok: true, result: { calendars: [] } },
      }))
      const config = eventKitAgentConfig({
        EIDO_EVENTKIT_HELPER_SOCKET: socketPath,
      })
      if (config.eventKitAgent === undefined)
        throw new Error("the agent socket was not read")
      const run = createAppleRunner(helperFile("rebuilt bytes\n"), {
        platform: "darwin",
        bridge: createSessionBridge(socketPath, config.eventKitAgent.ownerUid),
      })
      await expect(run(request)).rejects.toMatchObject({ code: "unavailable" })
      expect(fake.connections()).toBe(0)
    }
  )
})
