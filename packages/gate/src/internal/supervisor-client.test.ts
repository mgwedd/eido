import { createServer, type Server } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, describe, expect, test } from "vitest"
import {
  SupervisorRequestError,
  SupervisorUnavailableError,
  createSupervisorClient,
} from "./supervisor-client"
import { socketAddress } from "./test-fixtures"

type Route = { status: number; body: unknown; delayMs?: number }

const JOBS = {
  processes: [{ name: "core", state: "starting", controllable: true }],
  tasks: [],
}
const HASH = "b".repeat(64)

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

/** A stand-in supervisor that answers `routes` by "METHOD /path" and records each request. */
async function supervisor(routes: Record<string, Route>) {
  const dir = mkdtempSync(join(tmpdir(), "sv-client-"))
  const socketPath = socketAddress(dir, "supervisor.sock")
  const seen: string[] = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      const key = `${req.method} ${req.url}`
      seen.push(`${key} ${Buffer.concat(chunks).toString("utf8")}`.trim())
      const route = routes[key] ?? {
        status: 404,
        body: { error: "not_found", message: key },
      }
      setTimeout(() => {
        res.writeHead(route.status, { "content-type": "application/json" })
        res.end(
          typeof route.body === "string"
            ? route.body
            : JSON.stringify(route.body)
        )
      }, route.delayMs ?? 0)
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  cleanups.push(() => {
    server.closeAllConnections()
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { socketPath, seen }
}

describe("createSupervisorClient", () => {
  test("sends the job request and returns the checked status", async () => {
    const s = await supervisor({
      "POST /jobs/restart": { status: 202, body: JOBS },
    })
    const client = createSupervisorClient({ socketPath: s.socketPath })
    expect(await client.restart(["core", "llama"])).toEqual(JOBS)
    expect(s.seen).toEqual(['POST /jobs/restart {"names":["core","llama"]}'])
  })

  test("reads and writes settings against the hash", async () => {
    const settings = { sha256: HASH, settings: { EIDO_WEB_PORT: "3001" } }
    const s = await supervisor({
      "GET /settings": { status: 200, body: { sha256: null, settings: {} } },
      "POST /settings": { status: 200, body: settings },
    })
    const client = createSupervisorClient({ socketPath: s.socketPath })
    expect(await client.settings()).toEqual({ sha256: null, settings: {} })
    expect(
      await client.writeSettings({
        expectedSha256: null,
        set: { EIDO_WEB_PORT: "3001" },
      })
    ).toEqual(settings)
    expect(s.seen[1]).toBe(
      'POST /settings {"expectedSha256":null,"set":{"EIDO_WEB_PORT":"3001"}}'
    )
  })

  test("calls each route by its fixed path", async () => {
    const models = { active: "m", profiles: [] }
    const s = await supervisor({
      "GET /jobs": { status: 200, body: JOBS },
      "POST /jobs/start": { status: 202, body: JOBS },
      "POST /jobs/stop": { status: 202, body: JOBS },
      "GET /models": { status: 200, body: models },
      "POST /models/use": { status: 200, body: models },
      "POST /models/fetch": { status: 202, body: JOBS },
    })
    const client = createSupervisorClient({ socketPath: s.socketPath })
    expect(await client.jobs()).toEqual(JOBS)
    expect(await client.start(["llama"])).toEqual(JOBS)
    expect(await client.stop(["core"])).toEqual(JOBS)
    expect(await client.models()).toEqual(models)
    expect(await client.useModel("m")).toEqual(models)
    expect(await client.fetchModel("m")).toEqual(JOBS)
    expect(s.seen).toEqual([
      "GET /jobs",
      'POST /jobs/start {"names":["llama"]}',
      'POST /jobs/stop {"names":["core"]}',
      "GET /models",
      'POST /models/use {"id":"m"}',
      'POST /models/fetch {"id":"m"}',
    ])
  })

  test("reads, looks for, closes and starts an update by its fixed paths", async () => {
    const update = { daily: false, looking: false }
    const s = await supervisor({
      "GET /update": { status: 200, body: update },
      "POST /update/look": { status: 202, body: { ...update, looking: true } },
      "POST /update/again": { status: 200, body: update },
      "POST /update/seen": { status: 200, body: update },
      "POST /update/start": { status: 202, body: update },
    })
    const client = createSupervisorClient({ socketPath: s.socketPath })
    expect(await client.update()).toEqual(update)
    expect(await client.lookForUpdate()).toEqual({ ...update, looking: true })
    expect(await client.offerUpdateAgain()).toEqual(update)
    expect(await client.updateSeen()).toEqual(update)
    const start = {
      payload: "{}",
      approvalId: "approval-1",
      nonce: "n".repeat(43),
      assertion: {
        credentialId: "AAAA",
        authenticatorData: "AAAA",
        clientDataJSON: "AAAA",
        signature: "AAAA",
      },
    }
    expect(await client.startUpdate(start)).toEqual(update)
    expect(s.seen).toEqual([
      "GET /update",
      "POST /update/look {}",
      "POST /update/again {}",
      "POST /update/seen {}",
      `POST /update/start ${JSON.stringify(start)}`,
    ])
  })

  test("waits longer for an update to start, since the supervisor asks GitHub again", async () => {
    const s = await supervisor({
      "GET /jobs": { status: 200, body: JOBS, delayMs: 300 },
      "POST /update/start": {
        status: 202,
        body: { daily: false, looking: false },
        delayMs: 300,
      },
    })
    const client = createSupervisorClient({
      socketPath: s.socketPath,
      timeoutMs: 100,
    })
    await expect(client.jobs()).rejects.toBeInstanceOf(
      SupervisorUnavailableError
    )
    await expect(
      client.startUpdate({
        payload: "{}",
        approvalId: "approval-1",
        nonce: "n".repeat(43),
        assertion: {
          credentialId: "AAAA",
          authenticatorData: "AAAA",
          clientDataJSON: "AAAA",
          signature: "AAAA",
        },
      })
    ).resolves.toEqual({ daily: false, looking: false })
  })

  test("asks for the setup and relays its three changes", async () => {
    const setup = {
      install: { platform: "darwin", plane: "single" },
      facts: [{ check: "mac.disk", code: "enough" }],
      records: [],
      repaired: [],
    }
    const s = await supervisor({
      "GET /setup": { status: 200, body: setup },
      "POST /setup/records": { status: 200, body: setup },
      "POST /setup/settings": { status: 202, body: setup },
      "POST /setup/repairs": { status: 202, body: setup },
    })
    const client = createSupervisorClient({ socketPath: s.socketPath })
    expect(await client.setup()).toEqual(setup)
    expect(
      await client.recordSetup({
        step: "things/connect",
        version: 1,
        state: "skipped",
      })
    ).toEqual(setup)
    expect(
      await client.changeSettings({
        set: [{ key: "EIDO_APPLE_CALENDARS", value: "*" }],
      })
    ).toEqual(setup)
    expect(await client.repair({ repair: "start-core" })).toEqual(setup)
    expect(s.seen).toEqual([
      "GET /setup",
      'POST /setup/records {"step":"things/connect","version":1,"state":"skipped"}',
      'POST /setup/settings {"set":[{"key":"EIDO_APPLE_CALENDARS","value":"*"}]}',
      'POST /setup/repairs {"repair":"start-core"}',
    ])
  })

  test("takes no setup that does not fit its schema", async () => {
    const s = await supervisor({
      "GET /setup": { status: 200, body: { facts: [], records: [] } },
    })
    const client = createSupervisorClient({ socketPath: s.socketPath })
    await expect(client.setup()).rejects.toMatchObject({ code: "bad_response" })
  })

  test("reads and sets start at login, and raises unsupported off macOS (#664)", async () => {
    const s = await supervisor({
      "GET /login-item": { status: 200, body: { enabled: false } },
      "POST /login-item": { status: 200, body: { enabled: true } },
    })
    const client = createSupervisorClient({ socketPath: s.socketPath })
    expect(await client.loginItem()).toEqual({ enabled: false })
    expect(await client.setLoginItem(true)).toEqual({ enabled: true })
    expect(s.seen).toEqual([
      "GET /login-item",
      'POST /login-item {"enabled":true}',
    ])
    const linux = await supervisor({
      "GET /login-item": {
        status: 501,
        body: { error: "unsupported", message: "macOS only" },
      },
    })
    const off = createSupervisorClient({ socketPath: linux.socketPath })
    await expect(off.loginItem()).rejects.toMatchObject({
      status: 501,
      code: "unsupported",
    })
  })

  test("rejects a start at login reply that is not a boolean", async () => {
    const s = await supervisor({
      "GET /login-item": { status: 200, body: { enabled: "yes" } },
    })
    const client = createSupervisorClient({ socketPath: s.socketPath })
    await expect(client.loginItem()).rejects.toMatchObject({
      code: "bad_response",
    })
  })

  test("raises the supervisor's refusal with its code", async () => {
    const s = await supervisor({
      "POST /settings": {
        status: 409,
        body: { error: "stale_settings", message: "read it again" },
      },
    })
    const client = createSupervisorClient({ socketPath: s.socketPath })
    const error = await client
      .writeSettings({ expectedSha256: HASH, set: {} })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SupervisorRequestError)
    expect(error).toMatchObject({
      status: 409,
      code: "stale_settings",
      message: "read it again",
    })
  })

  test("rejects a reply that fails its schema, success or refusal", async () => {
    const s = await supervisor({
      "GET /jobs": {
        status: 200,
        body: {
          processes: [{ name: "vault", state: "running", controllable: false }],
          tasks: [],
        },
      },
      "GET /models": { status: 200, body: "not json" },
      "GET /login-item": {
        status: 500,
        body: { error: "teapot", message: "x" },
      },
    })
    const client = createSupervisorClient({ socketPath: s.socketPath })
    await expect(client.jobs()).rejects.toMatchObject({
      code: "bad_response",
      message: "the supervisor's response is not a StackJobStatus",
    })
    await expect(client.models()).rejects.toMatchObject({
      code: "bad_response",
    })
    await expect(client.loginItem()).rejects.toMatchObject({
      status: 500,
      code: "bad_response",
      message: "the supervisor's refusal is not a StackError",
    })
  })

  test("rejects a 200 where the route answers 202", async () => {
    const s = await supervisor({
      "POST /jobs/stop": { status: 200, body: JOBS },
    })
    const client = createSupervisorClient({ socketPath: s.socketPath })
    await expect(client.stop(["core"])).rejects.toMatchObject({
      code: "bad_response",
    })
  })

  test("times out after 2 s by default", async () => {
    const s = await supervisor({
      "GET /jobs": { status: 200, body: JOBS, delayMs: 2500 },
    })
    const client = createSupervisorClient({ socketPath: s.socketPath })
    const started = Date.now()
    await expect(client.jobs()).rejects.toBeInstanceOf(
      SupervisorUnavailableError
    )
    const waited = Date.now() - started
    expect(waited).toBeGreaterThanOrEqual(1900)
    expect(waited).toBeLessThan(2400)
  })

  test("says whether the supervisor had the request when its answer is missing", async () => {
    const s = await supervisor({
      "GET /jobs": { status: 200, body: JOBS },
      "GET /settings": { status: 200, body: {}, delayMs: 500 },
    })
    const client = createSupervisorClient({
      socketPath: s.socketPath,
      timeoutMs: 100,
    })
    await expect(client.settings()).rejects.toMatchObject({ asked: true })
    // Also over a connection that is kept from an earlier request.
    await client.jobs()
    await expect(client.settings()).rejects.toMatchObject({ asked: true })
  })

  test("reports an absent supervisor as unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sv-client-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const client = createSupervisorClient({
      socketPath: socketAddress(dir, "supervisor.sock"),
    })
    await expect(client.jobs()).rejects.toMatchObject({
      message: "the stack supervisor is not reachable",
      asked: false,
    })
  })
})
