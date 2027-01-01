import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { RequestListener, Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createIntentClient } from "./client"
import { createGateServer, listen } from "./http"
import { propose } from "./intents"
import { dataPlaneHandler } from "./routes"
import { sample, setup, socketAddress } from "./test-fixtures"
import type { Setup } from "./test-fixtures"

// What a proposal's answer, or the lack of one, says about the gate: that it has the change, that
// it does not, or neither. Only the last may not be sent again as if nothing had happened.

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e"
const proposal = {
  intent: sample("things.add_todo"),
  origin: "reactive" as const,
}

let dir: string
let servers: Server[]
let current: Setup | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-propose-"))
  servers = []
})

afterEach(() => {
  for (const server of servers) {
    server.closeAllConnections()
    server.close()
  }
  current?.cleanup()
  current = undefined
  rmSync(dir, { recursive: true, force: true })
})

const socketPath = () => socketAddress(dir, "gate.sock")

async function clientFor(server: Server, timeoutMs = 5000) {
  servers.push(server)
  await listen(server, socketPath(), 0o600)
  return createIntentClient({ socketPath: socketPath(), timeoutMs })
}

const answering = (status: number, body: string): RequestListener => {
  return (_request, response) => {
    response.writeHead(status, { "content-type": "application/json" })
    response.end(body)
  }
}

describe("a proposal whose outcome is not known", () => {
  it.each<[string, RequestListener]>([
    ["is never answered", () => undefined],
    ["loses its connection", (request) => request.socket.destroy()],
    [
      "loses it halfway through the answer",
      (_request, response) => {
        response.writeHead(201, { "content-length": 100 })
        response.write("{", () => response.destroy())
      },
    ],
    ["is stored under an id nobody can read", answering(201, "{}")],
  ])("rejects as unconfirmed when it %s", async (_name, listener) => {
    const client = await clientFor(createServer(listener), 200)
    await expect(client.propose(proposal)).rejects.toMatchObject({
      name: "GateUnconfirmedError",
    })
  })

  it("is a plain failure to reach the gate when it was never sent", async () => {
    const client = createIntentClient({ socketPath: socketPath() })
    await expect(client.propose(proposal)).rejects.toMatchObject({
      name: "GateUnavailableError",
    })
  })

  it.each([500, 503])(
    "is a refusal when the gate answers %i, for then it stored nothing",
    async (status) => {
      const client = await clientFor(
        createServer(answering(status, '{"code":"unavailable","message":"x"}'))
      )
      await expect(client.propose(proposal)).rejects.toMatchObject({
        name: "GateRequestError",
        status,
        code: "unavailable",
      })
    }
  )

  it("is answered with the stored intent when running it breaks", async () => {
    const s = (current = setup())
    const state = { db: s.db, policy: s.policy }
    const client = await clientFor(
      createGateServer(
        "test",
        dataPlaneHandler(
          () => state,
          undefined,
          () => Promise.reject(new Error("disk full"))
        ),
        () => undefined
      )
    )
    expect(await client.propose({ ...proposal, id: ID })).toEqual({
      id: ID,
      tier: "auto",
      state: "approved",
    })
  })

  it("leaves a read that was never answered as a gate out of reach", async () => {
    const client = await clientFor(
      createServer(() => undefined),
      200
    )
    await expect(client.status(ID)).rejects.toMatchObject({
      name: "GateUnavailableError",
    })
  })
})

describe("a proposal under an id the caller picked", () => {
  async function gate() {
    const s = (current = setup())
    const state = { db: s.db, policy: s.policy }
    const client = await clientFor(
      createGateServer(
        "test",
        dataPlaneHandler(() => state),
        () => undefined
      )
    )
    return { s, client }
  }

  it("is stored under it, and waits when asked to", async () => {
    const { client } = await gate()
    expect(await client.propose({ ...proposal, id: ID, waits: true })).toEqual({
      id: ID,
      tier: "approval",
      state: "pending",
    })
    expect(await client.status(ID)).toMatchObject({
      kind: "things.add_todo",
      state: "pending",
    })
  })

  it("is refused when the id names an intent already, which stays as it is", async () => {
    const { s, client } = await gate()
    const first = propose(s.db, s.policy, proposal)
    if (!first.ok) throw new Error(first.code)
    const intent = sample("things.add_todo", { title: "Another" })
    await expect(
      client.propose({ ...proposal, intent, id: first.intentId })
    ).rejects.toMatchObject({
      status: 422,
      code: "invalid_payload",
      errors: ["$.id: already names an intent"],
    })
    expect(s.db.prepare("SELECT payload_hash FROM intents").all()).toEqual([
      { payload_hash: first.payloadHash },
    ])
  })

  it.each(["intent-1", ID.toUpperCase(), ID.replace("-469f-", "-169f-")])(
    "takes no id but a random UUID: %s",
    async (id) => {
      const { client } = await gate()
      await expect(client.propose({ ...proposal, id })).rejects.toMatchObject({
        status: 400,
        code: "invalid_request",
      })
    }
  )
})
