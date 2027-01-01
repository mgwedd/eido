import { describe, it, vi } from "vitest"
import assert from "node:assert/strict"

import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js"

import {
  AGENT_OFFLINE,
  AGENT_TIMEOUT,
  AgentHub,
  AWAY_TICKS,
  duration,
  RELAY_BUSY,
  type AgentHubOptions,
} from "../relay/hub.js"
import type { RelayConfig } from "../relay/config.js"
import { sha256 } from "../relay/crypto.js"
import { createRelay } from "../relay/server.js"
import { MemoryStateStore } from "../relay/store.js"

function request(id: number | string, method = "tools/list"): JSONRPCMessage {
  return { jsonrpc: "2.0", id, method, params: {} }
}

function errorCode(m: JSONRPCMessage | undefined): number | undefined {
  return m && "error" in m ? m.error.code : undefined
}

function errorMessage(m: JSONRPCMessage | undefined): string {
  return m && "error" in m ? m.error.message : ""
}

describe("relay AgentHub", () => {
  it("answers at once with an error when the Mac is not connected", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 1000, connectWaitMs: 0 })
    const reply = await hub.forward(request(1))
    assert.equal(errorCode(reply), AGENT_OFFLINE)
    assert.equal(reply && "id" in reply ? reply.id : undefined, 1)
  })

  it("rewrites ids so two callers using the same id do not collide", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 5000 })
    const poll = hub.poll(1000)
    const a = hub.forward(request(1, "a"))
    const b = hub.forward(request(1, "b"))

    const first = await poll
    const rest = await hub.poll(0)
    const delivered = [...first, ...rest]
    assert.equal(delivered.length, 2)
    const ids = delivered.map((m) => ("id" in m ? m.id : undefined))
    assert.notEqual(ids[0], ids[1])
    assert.ok(ids.every((id) => typeof id === "string" && id.startsWith("r")))

    // Answer b first, then a; each caller gets its own result with its own id.
    const byMethod = new Map(
      delivered.map((m) => ["method" in m ? m.method : "", m])
    )
    const mb = byMethod.get("b")
    const ma = byMethod.get("a")
    assert.ok(mb && "id" in mb && ma && "id" in ma)
    hub.deliver([{ jsonrpc: "2.0", id: mb.id, result: { which: "b" } }])
    hub.deliver([{ jsonrpc: "2.0", id: ma.id, result: { which: "a" } }])

    const [ra, rb] = await Promise.all([a, b])
    assert.deepEqual(ra, { jsonrpc: "2.0", id: 1, result: { which: "a" } })
    assert.deepEqual(rb, { jsonrpc: "2.0", id: 1, result: { which: "b" } })
  })

  it("times out a request the Mac never answers and drops it from the queue", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 30 })
    await hub.poll(0) // marks the Mac as recently seen
    const reply = await hub.forward(request(7))
    assert.equal(errorCode(reply), AGENT_TIMEOUT)
    assert.deepEqual(await hub.poll(0), [])
  })

  it("ignores responses with unknown ids", () => {
    const hub = new AgentHub({ requestTimeoutMs: 1000 })
    assert.equal(
      hub.deliver([{ jsonrpc: "2.0", id: "r999", result: {} }, "junk", null]),
      0
    )
  })

  it("refuses new requests when the queue is full", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 5000, queueLimit: 2 })
    await hub.poll(0)
    void hub.forward(request(1))
    void hub.forward(request(2))
    assert.equal(errorCode(await hub.forward(request(3))), RELAY_BUSY)
    hub.close()
  })

  it("forwards notifications but never returns a reply for them", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 1000 })
    const poll = hub.poll(1000)
    const reply = await hub.forward({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    })
    assert.equal(reply, undefined)
    assert.deepEqual(await poll, [
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ])
  })

  it("requeues messages a closed poll could not take", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 5000 })
    const first = hub.poll(1000)
    const pending = hub.forward(request(1))
    const taken = await first
    hub.requeue(taken)
    const again = await hub.poll(0)
    assert.equal(again.length, 1)
    const m = again[0]
    assert.ok(m && "id" in m)
    hub.deliver([{ jsonrpc: "2.0", id: m.id, result: {} }])
    assert.deepEqual(await pending, { jsonrpc: "2.0", id: 1, result: {} })
  })

  it("counts the Mac as gone soon after its poll connection drops", async () => {
    let now = 1_000_000
    const hub = new AgentHub({
      requestTimeoutMs: 5000,
      connectWaitMs: 0,
      onlineGraceMs: 10_000,
      now: () => now,
    })
    const abort = new AbortController()
    const poll = hub.poll(25_000, abort.signal)
    assert.equal(hub.isOnline(), true)
    now += 20_000
    abort.abort()
    assert.deepEqual(await poll, [])
    // The poll started 20 s ago and the drop is not a sign of life.
    assert.equal(hub.isOnline(), false)
    assert.equal(errorCode(await hub.forward(request(1))), AGENT_OFFLINE)
  })

  it("stays connected between one poll ending and the next", async () => {
    let now = 1_000_000
    const hub = new AgentHub({
      requestTimeoutMs: 5000,
      onlineGraceMs: 10_000,
      now: () => now,
    })
    await hub.poll(0)
    now += 5_000
    assert.equal(hub.isOnline(), true)
    now += 6_000
    assert.equal(hub.isOnline(), false)
  })

  it("fails outstanding requests on close", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 5000 })
    await hub.poll(0)
    const pending = hub.forward(request(1))
    hub.close()
    assert.equal(errorCode(await pending), AGENT_OFFLINE)
  })

  it("says a delivered request that timed out may have happened, and an undelivered one did not", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 40 })
    const poll = hub.poll(1000)
    const delivered = hub.forward(request(1, "tools/call"))
    await poll
    assert.match(
      errorMessage(await delivered),
      /may still have happened\. Check before retrying/
    )
    const queued = await hub.forward(request(2, "tools/call"))
    assert.equal(errorCode(queued), AGENT_TIMEOUT)
    assert.match(errorMessage(queued), /nothing was done/)
  })

  it("never reuses a request id across restarts, so a late answer matches nothing", async () => {
    const before = new AgentHub({ requestTimeoutMs: 5000 })
    const after = new AgentHub({ requestTimeoutMs: 50 })
    const polls = [before.poll(1000), after.poll(1000)]
    void before.forward(request(1))
    const pending = after.forward(request(1))
    const [[old], [fresh]] = (await Promise.all(polls)) as unknown as [
      [{ id: string }],
      [{ id: string }],
    ]
    assert.notEqual(old.id, fresh.id)
    assert.equal(after.deliver([{ jsonrpc: "2.0", id: old.id, result: {} }]), 0)
    assert.equal(errorCode(await pending), AGENT_TIMEOUT)
    before.close()
  })

  it("holds a request for an agent that is reconnecting", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 5000, connectWaitMs: 1000 })
    const pending = hub.forward(request(1))
    await new Promise((r) => setTimeout(r, 30))
    const [sent] = (await hub.poll(0)) as { id: string }[]
    assert.ok(sent, "the held request is handed to the first poll")
    hub.deliver([{ jsonrpc: "2.0", id: sent.id, result: { ok: true } }])
    assert.deepEqual(await pending, {
      jsonrpc: "2.0",
      id: 1,
      result: { ok: true },
    })
  })

  it("gives up on an agent that does not connect, and does not send it the request later", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 5000, connectWaitMs: 30 })
    const reply = await hub.forward(request(1))
    assert.equal(errorCode(reply), AGENT_OFFLINE)
    assert.deepEqual(await hub.poll(0), [])
  })

  describe("when the agent has just left, and still counts as connected", () => {
    /** Runs a test on a clock it moves, with the relay's real limits: 60 s for an answer, 15 s for a pick-up. */
    async function onMockClock(
      run: (
        hub: AgentHub,
        send: () => { reply: JSONRPCMessage | undefined }
      ) => Promise<void>
    ) {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date"],
        now: 1_000_000,
      })
      const hub = new AgentHub({
        requestTimeoutMs: 60_000,
        serviceName: "eido",
      })
      try {
        await run(hub, () => {
          const call: { reply: JSONRPCMessage | undefined } = {
            reply: undefined,
          }
          void hub
            .forward(request(1, "tools/call"))
            .then((m) => (call.reply = m))
          return call
        })
      } finally {
        hub.close()
        vi.useRealTimers()
      }
    }
    const pollOnce = (hub: AgentHub) => {
      const taken = hub.poll(0)
      vi.advanceTimersByTime(1) // a poll that waits 0 ms still ends on a timer
      return taken
    }
    const pass = async (ms: number) => {
      vi.advanceTimersByTime(ms)
      await new Promise((r) => setImmediate(r))
    }

    it("fails a call after 15 seconds, saying that nothing was done", async () => {
      await onMockClock(async (hub, send) => {
        await pollOnce(hub)
        await pass(3_000)
        assert.equal(hub.isOnline(), true)
        const call = send()
        await pass(14_999)
        assert.equal(call.reply, undefined)
        await pass(1)
        assert.equal(errorCode(call.reply), AGENT_OFFLINE)
        assert.match(
          errorMessage(call.reply),
          /^eido is not connected: the relay last heard from it 18 seconds ago\. Nothing was done\./
        )
        assert.deepEqual(await pollOnce(hub), [], "and the agent never gets it")
      })
    })

    it("fails a call after 15 seconds when the poll that took it was already gone", async () => {
      await onMockClock(async (hub, send) => {
        const poll = hub.poll(25_000)
        const call = send()
        hub.requeue(await poll)
        await pass(15_000)
        assert.equal(errorCode(call.reply), AGENT_OFFLINE)
      })
    })

    it("gives a call the full 60 seconds once a poll has taken it", async () => {
      await onMockClock(async (hub, send) => {
        await pollOnce(hub)
        const call = send()
        await pass(5_000)
        assert.equal((await pollOnce(hub)).length, 1)
        await pass(54_998) // the poll took 1 ms
        assert.equal(call.reply, undefined)
        await pass(1)
        assert.match(errorMessage(call.reply), /may still have happened/)
      })
    })

    it("waits again from an answer the agent delivers before its next poll", async () => {
      await onMockClock(async (hub, send) => {
        await pollOnce(hub)
        const call = send()
        await pass(14_000)
        hub.deliver([])
        await pass(14_999)
        assert.equal(call.reply, undefined)
        await pass(1)
        assert.equal(errorCode(call.reply), AGENT_OFFLINE)
      })
    })
  })

  describe("when the agent stays away", () => {
    const MINUTE = 60_000
    /** A hub whose agent polled once at the start, on a clock the test moves. */
    async function dropped(opts: Partial<AgentHubOptions> = {}) {
      let now = 1_000_000
      const hub = new AgentHub({
        requestTimeoutMs: 5000,
        connectWaitMs: 600,
        awayWaitMs: 20,
        serviceName: "eido",
        now: () => now,
        ...opts,
      })
      await hub.poll(0)
      const pass = (ms: number, ticks: number) => {
        now += ms
        for (let i = 0; i < ticks; i++) hub.tick()
      }
      const call = async () => {
        const started = Date.now()
        const reply = await hub.forward(request(1, "tools/call"))
        return {
          text: errorMessage(reply),
          code: errorCode(reply),
          tookMs: Date.now() - started,
        }
      }
      return { hub, pass, call }
    }

    it("waits the full time after a recent drop, and briefly once it has been gone about a minute", async () => {
      const { pass, call } = await dropped()
      pass(30_000, AWAY_TICKS - 1)
      const recent = await call()
      assert.equal(recent.code, AGENT_OFFLINE)
      assert.ok(recent.tookMs >= 550, `waited ${recent.tookMs} ms`)
      pass(2_000, 1)
      const away = await call()
      assert.equal(away.code, AGENT_OFFLINE)
      assert.ok(away.tookMs < 400, `waited ${away.tookMs} ms`)
    })

    it("waits the full time after a sleep, when the clock has jumped but the relay was not awake", async () => {
      const { pass, call } = await dropped()
      pass(8 * 60 * MINUTE, 1)
      const woken = await call()
      assert.ok(woken.tookMs >= 550, `waited ${woken.tookMs} ms`)
      assert.match(
        woken.text,
        /^eido is not connected: the relay last heard from it 8 hours ago\. Nothing was done\. It may still be starting, so try again in a minute\./
      )
    })

    it("waits the full time again once the agent has been back", async () => {
      const { hub, pass, call } = await dropped()
      pass(5 * MINUTE, AWAY_TICKS)
      await hub.poll(0)
      pass(11_000, 1)
      assert.ok((await call()).tookMs >= 550)
    })

    it("says how long it has been away, what is fine, and what to run", async () => {
      const onMac = await dropped({
        onMac: true,
        startCommand: "cd ~/dev/eido && pnpm stack:update",
      })
      onMac.pass(3 * 60 * MINUTE, AWAY_TICKS)
      assert.equal(
        (await onMac.call()).text,
        "eido is not connected: the relay last heard from it 3 hours ago. Nothing was done. " +
          "The relay is up and the Mac is awake, so it is the eido agent that is down. " +
          "To fix it, run this on the Mac: cd ~/dev/eido && pnpm stack:update"
      )
      // A relay on another host cannot tell whether the Mac is awake.
      const elsewhere = await dropped()
      elsewhere.pass(MINUTE + 1000, AWAY_TICKS)
      assert.equal(
        (await elsewhere.call()).text,
        "eido is not connected: the relay last heard from it 1 minute ago. Nothing was done. " +
          "The relay itself is up; the Mac may be asleep or offline, or the agent may have stopped. " +
          "To fix it, check that the eido agent is running on the Mac."
      )
    })

    it("says so when the agent has never connected", async () => {
      let now = 1_000_000
      const hub = new AgentHub({
        requestTimeoutMs: 5000,
        connectWaitMs: 0,
        serviceName: "eido",
        now: () => now,
      })
      now += 5 * MINUTE
      assert.match(
        errorMessage(await hub.forward(request(1))),
        /^eido is not connected: it has not connected since the relay started 5 minutes ago\. Nothing was done\./
      )
    })

    it("counts a one-agent relay's absent agent too, and passes on its settings", async () => {
      vi.useFakeTimers({ toFake: ["setInterval"] })
      const publicUrl = new URL("https://mac.example.ts.net")
      const config: RelayConfig = {
        publicUrl,
        resourceUrl: new URL("/mcp", publicUrl),
        listen: { host: "127.0.0.1", port: 0 },
        agentListen: { host: "127.0.0.1", port: 0 },
        stateDir: "",
        redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
        trustProxy: "loopback",
        allowedClients: undefined,
        serviceName: "Things",
        consentPurpose: "use it",
        scope: "things",
        ownerPassphraseHash: "",
        agentTokenHash: sha256("agent"),
        startCommand: "run-things",
        onMac: true,
        accessTokenTtlSec: 60,
        refreshTokenTtlSec: 60,
        requestTimeoutMs: 5000,
        maxClients: 1,
      }
      const relay = createRelay(config, { store: new MemoryStateStore() })
      try {
        vi.advanceTimersByTime(MINUTE)
        const reply = await relay.hub?.forward(request(1))
        assert.match(
          errorMessage(reply),
          /it is the Things agent that is down\. To fix it, run this on the Mac: run-things$/
        )
      } finally {
        relay.close()
        vi.useRealTimers()
      }
    })

    it("rounds a duration down to its largest unit", () => {
      const cases: [number, string][] = [
        [-5, "0 seconds"],
        [1_000, "1 second"],
        [59_999, "59 seconds"],
        [MINUTE, "1 minute"],
        [3_599_000, "59 minutes"],
        [3_600_000, "1 hour"],
        [86_399_000, "23 hours"],
        [3 * 86_400_000, "3 days"],
      ]
      for (const [ms, text] of cases) assert.equal(duration(ms), text)
    })
  })

  it("maps a cancellation to the relay's id, only for the caller who made the request", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 5000 })
    const poll = hub.poll(1000)
    const mine = hub.forward(request(1, "tools/call"), "a")
    const [sent] = (await poll) as { id: string }[]
    const cancel = {
      jsonrpc: "2.0" as const,
      method: "notifications/cancelled",
      params: { requestId: 1 },
    }
    await hub.forward(cancel, "b")
    assert.deepEqual(await hub.poll(0), [], "another caller cancels nothing")
    await hub.forward(cancel, "a")
    assert.deepEqual(await hub.poll(0), [
      { ...cancel, params: { requestId: sent?.id } },
    ])
    assert.ok(await mine, "and the waiting request is finished with")
  })

  it("just drops a cancelled request the Mac has not seen", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 5000 })
    await hub.poll(0)
    const pending = hub.forward(request("x"))
    await hub.forward({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: "x" },
    })
    await pending
    assert.deepEqual(await hub.poll(0), [])
  })

  it("does not requeue a request it has already given up on", async () => {
    const hub = new AgentHub({ requestTimeoutMs: 30 })
    const poll = hub.poll(1000)
    const pending = hub.forward(request(1))
    const taken = await poll
    await pending
    hub.requeue(taken)
    assert.deepEqual(await hub.poll(0), [])
  })
})
