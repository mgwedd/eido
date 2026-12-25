import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import { CLOSED_RULES } from "@eido/schemas"
import { createAssistantWork } from "./assistant/work"
import type { AssistantWork } from "./assistant/work"
import { GateRequestError, GateUnavailableError } from "./client"
import { close, createGateServer, listen } from "./http"
import { dataPlaneHandler } from "./routes"
import { setup, socketAddress } from "./test-fixtures"
import { createAssistantWorkClient } from "./work-client"
import type { AssistantWorkJob } from "./work-client"

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The gate's data plane on a real socket, with the work channel as main.ts wires it. */
async function gate(work: AssistantWork | undefined): Promise<string> {
  const s = setup()
  cleanups.push(() => s.cleanup())
  const dir = mkdtempSync(join(tmpdir(), "work-client-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const socketPath = socketAddress(dir, "gate.sock")
  const server = createGateServer(
    "test",
    dataPlaneHandler(
      () => ({ db: s.db, policy: s.policy }),
      undefined,
      undefined,
      undefined,
      undefined,
      work
    ),
    () => undefined
  )
  await listen(server, socketPath, 0o600)
  cleanups.push(async () => {
    work?.stop()
    server.closeAllConnections()
    await close(server)
  })
  return socketPath
}

const TRACKING = {
  owed: { count: 1, oldestDays: 3 },
  waiting: { count: 0, oldestDays: null },
  threads: [
    {
      direction: "owed" as const,
      counterparty: "Avery Quinn",
      subject: "Venue options",
      days: 3,
      sensitive: false,
      see: 100,
      hide: [],
      mail: {
        id: "m1",
        addresses: [],
        matches: { topics: [], unjudged: [] },
      },
    },
  ],
}

const REPLIES: AssistantWorkJob["job"] = {
  kind: "reply_tracking",
  party: "claude",
  layers: [CLOSED_RULES],
}

const unix = process.platform === "win32" ? describe.skip : describe

unix("createAssistantWorkClient", () => {
  test("takes a job and answers it, resolving the gate's ask", async () => {
    const work = createAssistantWork({ pollWaitMs: 50 })
    const client = createAssistantWorkClient({ socketPath: await gate(work) })
    const asked = work.ask(REPLIES)
    const jobs = await client.next()
    expect(jobs.map((job) => job.job)).toEqual([REPLIES])
    await client.answer(jobs[0]?.id ?? "", TRACKING)
    await expect(asked).resolves.toEqual(TRACKING)
  }, 30_000)

  test("a restarted core gets the job the old one took and never answered", async () => {
    const work = createAssistantWork({ pollWaitMs: 50 })
    const socketPath = await gate(work)
    const crashed = createAssistantWorkClient({ socketPath })
    const asked = work.ask(REPLIES)
    const taken = await crashed.next()
    expect(taken).toHaveLength(1)
    const restarted = createAssistantWorkClient({ socketPath })
    const jobs = await restarted.next()
    expect(jobs.map((job) => job.id)).toEqual(taken.map((job) => job.id))
    await restarted.answer(jobs[0]?.id ?? "", TRACKING)
    await expect(asked).resolves.toEqual(TRACKING)
  }, 30_000)

  test("returns no jobs after an idle wait", async () => {
    const work = createAssistantWork({ pollWaitMs: 20 })
    const client = createAssistantWorkClient({ socketPath: await gate(work) })
    expect(await client.next()).toEqual([])
  }, 30_000)

  test("carries a long answer of item texts through the socket", async () => {
    const work = createAssistantWork({ pollWaitMs: 50 })
    const client = createAssistantWorkClient({ socketPath: await gate(work) })
    const asked = work.ask({
      kind: "look_texts",
      items: [{ id: "m1", version: "v1", part: "every", cap: 0, hide: [] }],
    })
    const [job] = await client.next()
    const texts = {
      items: Array.from({ length: 20 }, (_, at) => ({
        id: `m${String(at)}`,
        text: "é".repeat(40_000),
      })),
    }
    await client.answer(job?.id ?? "", texts)
    await expect(asked).resolves.toEqual(texts)
  }, 30_000)

  test("hands on the access rules a poll carries, and only those", async () => {
    const access = {
      layers: [{ edition: 1, dial: 3, groups: [], lines: [] }],
      terms: [{ subject: "health", words: ["surgery"] }],
    }
    const polls: object[] = [{ jobs: [], access }, { jobs: [] }]
    const dir = mkdtempSync(join(tmpdir(), "work-client-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const socketPath = socketAddress(dir, "gate.sock")
    const server = createGateServer(
      "test",
      () => ({ status: 200, body: polls.shift() }),
      () => undefined
    )
    await listen(server, socketPath, 0o600)
    cleanups.push(async () => {
      server.closeAllConnections()
      await close(server)
    })
    const heard: unknown[] = []
    const client = createAssistantWorkClient({
      socketPath,
      onAccess: (given) => heard.push(given),
    })
    await client.next()
    await client.next()
    expect(heard).toEqual([access])
  }, 30_000)

  test("rejects with 404 when the gate runs without the assistant, or the job is gone", async () => {
    const client = createAssistantWorkClient({
      socketPath: await gate(undefined),
    })
    const missing = await client.next().catch((error: unknown) => error)
    expect(missing).toBeInstanceOf(GateRequestError)
    expect(missing).toMatchObject({ status: 404, code: "not_found" })
    await expect(
      client.answer("00000000-0000-4000-8000-000000000000", { failed: true })
    ).rejects.toMatchObject({ status: 404, code: "not_found" })
  }, 30_000)

  test("stops waiting when its signal aborts", async () => {
    const work = createAssistantWork({ pollWaitMs: 20_000 })
    const client = createAssistantWorkClient({ socketPath: await gate(work) })
    const controller = new AbortController()
    const waiting = client.next(controller.signal)
    controller.abort()
    await expect(waiting).rejects.toThrow(GateUnavailableError)
  }, 30_000)
})
