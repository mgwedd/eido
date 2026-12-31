import { mkdtempSync, rmSync } from "node:fs"
import type { Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRIEF_ROUTINE } from "@eido/schemas"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createRoutineClient, GateRequestError } from "../client"
import type { RoutineClient } from "../client"
import { close, createGateServer, listen } from "../http"
import { sample, socketAddress } from "../test-fixtures"
import {
  mailFromRowan,
  rentNote,
  routine,
  routineGate,
} from "./routine-gate.test-support"
import type { RoutineGate } from "./routine-gate.test-support"

// Core's client against the real routes over the real socket.

const TIMEOUT_MS = 30_000

let gate: RoutineGate
let server: Server
let dir: string
let client: RoutineClient
let told: string[]
beforeEach(async () => {
  vi.useFakeTimers({
    toFake: ["Date"],
    now: Date.parse("2027-02-01T14:00:00.000Z"),
  })
  gate = routineGate()
  told = []
  gate.state.notifyRoutine = (about) => {
    told.push(about)
    return Promise.resolve()
  }
  dir = mkdtempSync(join(tmpdir(), "eido-routines-"))
  const path = socketAddress(dir, "data.sock")
  server = createGateServer(
    "data-plane",
    async (request) => {
      const body = await request.body()
      const value: unknown =
        body.ok && body.text !== "" ? JSON.parse(body.text) : undefined
      return request.method === "GET" || request.method === "POST"
        ? gate.ask(request.method, request.path, value)
        : { status: 405, body: {} }
    },
    () => undefined
  )
  await listen(server, path, 0o600)
  client = createRoutineClient({ socketPath: path })
})
afterEach(async () => {
  await close(server)
  gate.cleanup()
  rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

const errorOf = async (answer: Promise<unknown>): Promise<GateRequestError> => {
  const error = await answer.then(
    () => undefined,
    (thrown: unknown) => thrown
  )
  if (!(error instanceof GateRequestError)) throw new Error(String(error))
  return error
}

it(
  "lists, checks, proposes the same step once, and alerts",
  async () => {
    expect(await client.list()).toEqual([
      {
        routine: BRIEF_ROUTINE,
        since: "2020-01-01T00:00:00.000Z",
        endsSince: "2020-01-01T00:00:00.000Z",
      },
    ])
    await gate.save([rentNote({ alert: true })])
    const step = { slot: "2027-02-01", step: 0 }
    expect(await client.check({ routine: rentNote(), ...step })).toMatchObject({
      outcome: "waits",
      confirm: "passkey",
    })
    const first = await client.propose("rent-note", step)
    expect(first).toMatchObject({ tier: "approval", state: "pending" })
    expect(await client.propose("rent-note", step)).toEqual(first)
    await client.alert("rent-note", { slot: "2027-02-01", about: "result" })
    expect(told).toEqual(["result"])
  },
  TIMEOUT_MS
)

it(
  "rejects with why a step was not proposed, and with what is wrong with what the model wrote",
  async () => {
    const step = { slot: "2027-02-01", step: 0 }
    expect(await errorOf(client.propose("rent-note", step))).toMatchObject({
      status: 409,
      code: "stopped",
    })
    await gate.save([rentNote()])
    gate.state.mailSenders = () => Promise.resolve([])
    expect(await errorOf(client.propose("rent-note", step))).toMatchObject({
      code: "account",
    })
    expect(
      await errorOf(
        client.alert("rent-note", { slot: "2027-02-01", about: "result" })
      )
    ).toMatchObject({ code: "stopped" })

    const written = routine([{ do: "write", request: "a to-do" }], {
      when: mailFromRowan,
    })
    await gate.save([written])
    const bad = {
      slot: `mail:${"a".repeat(64)}`,
      step: 0,
      intent: { ...sample("things.add_todo"), args: { title: 7 } },
    }
    for (const answer of [
      client.propose("rent-note", bad),
      client.check({ routine: written, ...bad }),
    ]) {
      const error = await errorOf(answer)
      expect([error.status, error.code]).toEqual([422, "invalid_payload"])
      expect(error.errors.join()).toContain("$.args.title")
    }
  },
  TIMEOUT_MS
)
