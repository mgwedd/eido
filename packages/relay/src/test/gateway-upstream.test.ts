/**
 * The gateway against an upstream driven by hand through its hub: the order
 * in which an agent polls and delivers must not leave its tools unlisted.
 */

import { afterAll as after, describe, it } from "vitest"
import assert from "node:assert/strict"
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js"

import { type Caller, Gateway } from "../relay/gateway.js"
import type { AgentHub } from "../relay/hub.js"

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until(
  check: () => boolean,
  what: string,
  ms = 2000
): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(10))
    if (check()) return
  assert.fail(`timed out waiting for ${what}`)
}

type Request = JSONRPCMessage & { id: string | number; method: string }

/** Poll once without waiting, and keep the requests. */
async function poll(hub: AgentHub): Promise<Request[]> {
  await wait(5)
  const got = await hub.poll(0)
  return got.filter((m): m is Request => "id" in m && "method" in m)
}

function answer(
  hub: AgentHub,
  req: Request,
  tools: string[],
  instructions?: string
): void {
  const result =
    req.method === "initialize"
      ? {
          protocolVersion: "2025-06-18",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "a", version: "0" },
          instructions,
        }
      : {
          tools: tools.map((name) => ({
            name,
            inputSchema: { type: "object" },
          })),
        }
  hub.deliver([{ jsonrpc: "2.0", id: req.id, result }])
}

const session = (id: string): Caller => ({ id, given: new Map() })

const names = (g: Gateway) => g.currentTools(["a"]).map((t) => t.name)

describe("gateway upstream lifecycle", () => {
  const gateways: Gateway[] = []
  after(() => {
    for (const g of gateways) g.close()
  })

  it("lists an upstream whose first word after a gap is a deliver, not a poll", async () => {
    // The drop check never runs here, so only the hub can notice it came online.
    const g = new Gateway({
      upstreams: [{ name: "a", label: "A" }],
      requestTimeoutMs: 2000,
      checkIntervalMs: 1e9,
    })
    gateways.push(g)
    const hub = g.hub("a")
    assert.ok(hub)
    hub.deliver([
      { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
    ])
    for (let i = 0; i < 6 && names(g).length === 0; i++) {
      for (const req of await poll(hub)) answer(hub, req, ["x"])
    }
    await until(() => names(g).includes("a__x"), "a__x to be listed")
  })

  it("lists an upstream again when it comes back while its last listing was unanswered", async () => {
    const g = new Gateway({
      upstreams: [{ name: "a", label: "A" }],
      requestTimeoutMs: 5000,
      onlineGraceMs: 60,
      checkIntervalMs: 10,
    })
    gateways.push(g)
    const hub = g.hub("a")
    assert.ok(hub)

    // Connect and answer initialize; leave the tools/list that follows unanswered.
    let pending: Request[] = []
    for (let i = 0; i < 6; i++) {
      for (const req of await poll(hub)) {
        if (req.method === "initialize") answer(hub, req, [])
        else pending.push(req)
      }
      if (pending.length > 0) break
    }
    assert.equal(pending[0]?.method, "tools/list")

    // It drops for longer than the grace, then comes back.
    await wait(150)
    for (let i = 0; i < 10 && names(g).length === 0; i++) {
      for (const req of await poll(hub)) answer(hub, req, ["y"])
    }
    await until(
      () => names(g).includes("a__y"),
      "a__y to be listed after the reconnect"
    )
    // The old listing's late answer changes nothing.
    for (const req of pending) answer(hub, req, ["stale"])
    pending = []
    await wait(20)
    assert.deepEqual(names(g), ["a__y"])
  })

  it("logs that an upstream answers again after it did not, and no failure for one that has left", async () => {
    const lines: string[] = []
    const g = new Gateway({
      upstreams: [{ name: "a", label: "A" }],
      requestTimeoutMs: 600,
      onlineGraceMs: 300,
      checkIntervalMs: 10,
      log: (l) => lines.push(l),
    })
    gateways.push(g)
    const hub = g.hub("a")
    assert.ok(hub)
    const answering = async (done: () => boolean) => {
      for (let i = 0; i < 20 && !done(); i++)
        for (const req of await poll(hub)) answer(hub, req, ["x"])
    }
    const said = (line: string) => lines.filter((l) => l === line).length
    await answering(() => said("upstream a: 1 tools") === 1)

    // It polls on and answers nothing.
    void g.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }, ["a"])
    for (
      let i = 0;
      i < 1000 && said("upstream a: tools/list failed (-32001)") === 0;
      i++
    )
      await poll(hub)
    assert.equal(said("upstream a: tools/list failed (-32001)"), 1)
    assert.equal(said("upstream a: disconnected"), 0)

    // The same list as before is news now, once.
    for (const id of [2, 3]) {
      const reply = g.handle({ jsonrpc: "2.0", id, method: "tools/list" }, [
        "a",
      ])
      let got = false
      void reply.then(() => (got = true))
      await answering(() => got)
    }
    assert.equal(said("upstream a: 1 tools"), 2)

    // It takes a listing with it when it leaves.
    void g.handle({ jsonrpc: "2.0", id: 4, method: "tools/list" }, ["a"])
    await poll(hub)
    await until(
      () => said("upstream a: disconnected") === 1,
      "the drop to be logged"
    )
    await wait(700)
    assert.equal(said("upstream a: tools/list failed (-32001)"), 1)
  })

  const make = (
    extra: { listWaitMs?: number; connectWaitMs?: number } = {}
  ) => {
    const g = new Gateway({
      upstreams: [{ name: "a", label: "A" }],
      requestTimeoutMs: 5000,
      checkIntervalMs: 10,
      ...extra,
    })
    gateways.push(g)
    const hub = g.hub("a")
    assert.ok(hub)
    return { g, hub }
  }
  const list = async (g: Gateway) => {
    const reply = await g.handle(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      ["a"]
    )
    assert.ok(reply && "result" in reply)
    const listed = (reply.result as { tools: { name: string }[] }).tools.map(
      (t) => t.name
    )
    // The gateway's own tool comes last, whoever is connected.
    assert.equal(listed.pop(), "relay__status")
    return listed
  }
  async function connected(g: Gateway, hub: AgentHub): Promise<void> {
    for (let i = 0; i < 10 && names(g).length === 0; i++)
      for (const req of await poll(hub)) answer(hub, req, ["x"])
    assert.deepEqual(names(g), ["a__x"])
  }

  it(
    "answers tools/list from the last list when an upstream stays silent",
    { timeout: 2000 },
    async () => {
      const { g, hub } = make({ listWaitMs: 50 })
      await connected(g, hub)
      assert.deepEqual(await list(g), ["a__x"])
    }
  )

  it("waits just after starting for an upstream that has not connected yet", async () => {
    const { g, hub } = make()
    const listing = list(g)
    await connected(g, hub)
    assert.deepEqual(await listing, ["a__x"])
  })

  const callTool = (g: Gateway, name: string, scopes = ["a"]) =>
    g.handle(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name } },
      scopes
    )
  const errorText = (reply: JSONRPCMessage | undefined) =>
    reply && "error" in reply ? reply.error.message : ""
  const statusText = async (g: Gateway, scopes = ["a"]) => {
    const reply = await callTool(g, "relay__status", scopes)
    assert.ok(reply && "result" in reply)
    return (
      (reply.result as { content: { text: string }[] }).content[0]?.text ?? ""
    )
  }

  it("says a tool its agent has turned off is off, after asking the agent again", async () => {
    const { g, hub } = make()
    await connected(g, hub)
    const call = callTool(g, "a__off")
    const [asked] = await poll(hub)
    assert.equal(
      asked?.method,
      "tools/list",
      "asks what the agent offers now, and does not run the call"
    )
    answer(hub, asked, ["x"])
    assert.match(
      errorText(await call),
      /^Unknown tool: A is connected but does not offer "off" now\. .*turned off.*List the tools again/
    )
    assert.deepEqual(await hub.poll(0), [])
  })

  it("runs a tool the agent added without saying so", async () => {
    const { g, hub } = make()
    await connected(g, hub)
    const call = callTool(g, "a__new")
    const [asked] = await poll(hub)
    assert.ok(asked)
    answer(hub, asked, ["x", "new"])
    const [sent] = await poll(hub)
    assert.equal(sent?.method, "tools/call")
    hub.deliver([
      { jsonrpc: "2.0", id: sent?.id ?? "", result: { content: [] } },
    ])
    assert.deepEqual(await call, {
      jsonrpc: "2.0",
      id: 2,
      result: { content: [] },
    })
  })

  it("leaves an unlisted tool to the agent when it does not say what it offers", async () => {
    const { g, hub } = make({ listWaitMs: 20 })
    await connected(g, hub)
    void callTool(g, "a__new")
    await poll(hub)
    await wait(40)
    assert.equal((await poll(hub))[0]?.method, "tools/call")
  })

  it("says at connect what a Bad Gateway means, with the Mac's part only on a Mac, and names no upstream", async () => {
    const instructions = async (onMac: boolean) => {
      const g = new Gateway({
        upstreams: [{ name: "secretary", label: "Sec" }],
        requestTimeoutMs: 1000,
        connectWaitMs: 0,
        onMac,
      })
      gateways.push(g)
      const reply = await g.handle(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "t", version: "0" },
          },
        },
        ["secretary"]
      )
      assert.ok(reply && "result" in reply)
      // What it says about each upstream follows, a paragraph each.
      return (
        (reply.result as { instructions?: string }).instructions?.split(
          "\n\n"
        )[0] ?? ""
      )
    }
    const mac = await instructions(true)
    assert.match(
      mac,
      /Bad Gateway, a connection error or no answer, the relay itself was not reached: the owner's Mac is asleep or offline/
    )
    assert.match(
      mac,
      /A call you started while it was away did nothing\. One already under way when it went may have been carried out/
    )
    assert.match(
      mac,
      /read before you repeat a change; if the tool takes a request key, repeat it with the same key\. Do not keep retrying: tell the owner once/
    )
    assert.match(
      mac,
      /run packages\/relay\/deploy\/macos\/relay-status\.sh in their eido checkout/
    )
    assert.match(mac, /relay__status says which agents are connected/)
    const linux = await instructions(false)
    assert.match(linux, /Bad Gateway/)
    assert.doesNotMatch(linux, /Mac/)
    assert.doesNotMatch(mac + linux, /secretary|Sec\b/)
  })

  it("reports each covered upstream, connected or away, and never names another", async () => {
    let now = 1_000_000
    const g = new Gateway({
      upstreams: [
        { name: "a", label: "A", startCommand: "run-a" },
        { name: "b", label: "Bee", startCommand: "run-b" },
      ],
      requestTimeoutMs: 5000,
      checkIntervalMs: 5,
      connectWaitMs: 0,
      onMac: true,
      now: () => now,
    })
    gateways.push(g)
    const hub = g.hub("a")
    assert.ok(hub)
    await connected(g, hub)
    assert.equal(await statusText(g), "A (a__*): connected, 1 tool.")
    const both = await statusText(g, ["a", "b"])
    assert.match(
      both,
      /^Bee \(b__\*\): not connected; it has not connected since the relay started/m
    )

    now += 2 * 3_600_000
    // It counts as away after 30 checks of 5 ms.
    let away = ""
    for (
      const end = Date.now() + 5000;
      Date.now() < end && !away.includes("is down");
      await wait(20)
    )
      away = await statusText(g)
    assert.equal(
      away,
      "A (a__*): not connected; the relay last heard from it 2 hours ago. The tools it last offered (1) are still listed, but calls to them fail until it is back. " +
        "The relay is up and the Mac is awake, so it is the A agent that is down. To fix it, run this on the Mac: run-a"
    )
    // An upstream outside the token reads the same as one that does not exist.
    const hidden = errorText(await callTool(g, "b__x"))
    assert.equal(
      hidden.replace("b__x", "zzz__x"),
      errorText(await callTool(g, "zzz__x"))
    )
    assert.doesNotMatch(hidden, /Bee|run-b|b__ /)
    assert.match(
      hidden,
      /^Unknown tool: b__x\. Nothing was done\. This connection covers only tools whose names start with a__ or relay__\./
    )
  })

  it("passes a client's cancellation to the upstream running its call", async () => {
    const { g, hub } = make()
    await connected(g, hub)
    const call = g.handle(
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "a__x" } },
      ["a"],
      session("s1")
    )
    const [sent] = await poll(hub)
    assert.equal(sent?.method, "tools/call")
    await g.handle(
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 9 },
      },
      ["a"],
      session("s1")
    )
    assert.deepEqual(await hub.poll(0), [
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: sent?.id },
      },
    ])
    await call
  })
})

describe("an upstream's instructions", () => {
  const stops: (() => void)[] = []
  after(() => {
    for (const stop of stops) stop()
  })

  /** A gateway for "a" and "b", with an agent for "a" that starts and stops, and its instructions. */
  function start(extra: { listWaitMs?: number; connectWaitMs?: number } = {}) {
    const g = new Gateway({
      upstreams: [
        { name: "a", label: "A" },
        { name: "b", label: "Bee" },
      ],
      requestTimeoutMs: 5000,
      onlineGraceMs: 40,
      checkIntervalMs: 5,
      listWaitMs: 1000,
      ...extra,
    })
    stops.push(() => g.close())
    const hub = g.hub("a")
    assert.ok(hub)
    const agent = {
      says: "Read first." as string | undefined,
      running: false,
      initialized: 0,
      ran: 0,
      /** Holds the answer to initialize back until the agent has run a call. */
      slowToIntroduce: false,
      result: { content: [{ type: "text", text: "{}" }] } as Record<
        string,
        unknown
      >,
      async up() {
        agent.running = true
        const held: Request[] = []
        while (agent.running) {
          for (const req of await poll(hub)) {
            if (req.method === "tools/call") {
              agent.ran++
              hub.deliver([
                { jsonrpc: "2.0", id: req.id, result: agent.result },
              ])
            } else if (
              req.method === "initialize" &&
              agent.slowToIntroduce &&
              agent.ran === 0
            )
              held.push(req)
            else answer(hub, req, ["x"], agent.says)
            if (req.method === "initialize") agent.initialized++
          }
          if (agent.ran > 0)
            for (const req of held.splice(0))
              setTimeout(() => answer(hub, req, ["x"], agent.says), 20)
        }
      },
      async again() {
        const before = agent.initialized
        agent.running = false
        await until(() => !hub.isOnline(), "the agent to drop")
        await wait(20)
        void agent.up()
        await until(() => agent.initialized > before, "the agent to come back")
        await wait(20)
      },
    }
    const ask = async (
      caller: Caller,
      method: string,
      params: Record<string, unknown>,
      scopes = ["a"]
    ) => {
      const reply = await g.handle(
        { jsonrpc: "2.0", id: 1, method, params },
        scopes,
        caller
      )
      assert.ok(reply && "result" in reply, JSON.stringify(reply))
      return reply.result
    }
    const open = async (caller: Caller, scopes = ["a"]) =>
      String(
        (
          await ask(
            caller,
            "initialize",
            { protocolVersion: "2025-06-18" },
            scopes
          )
        ).instructions
      )
    const call = async (caller: Caller, name = "a__x", scopes = ["a"]) =>
      (
        (await ask(caller, "tools/call", { name }, scopes)).content as {
          text: string
        }[]
      ).map((c) => c.text)
    stops.push(() => (agent.running = false))
    return { g, agent, open, call }
  }
  const ADDED =
    /^Added once by the relay: .*\n\nTools named a__\*: Read first\.$/

  it("are waited for at connect just after the relay starts", async () => {
    const { agent, open, call } = start()
    const s = session("s")
    const opening = open(s)
    await wait(50)
    void agent.up()
    assert.match(await opening, /\n\nTools named a__\*: Read first\.$/)
    assert.deepEqual(await call(s), ["{}"], "and not said again")
  })

  it(
    "are not waited for past the limit, or once the relay has been up a while",
    { timeout: 2000 },
    async () => {
      const asked = Date.now()
      assert.match(
        await start({ listWaitMs: 50 }).open(session("s")),
        /A had not connected when this was written/
      )
      assert.match(
        await start({ connectWaitMs: 0, listWaitMs: 60_000 }).open(
          session("s")
        ),
        /A had not connected/
      )
      assert.ok(Date.now() - asked < 1000)
    }
  )

  it("come with relay__status, where a session told without them is sent, or else with the first tool answer, once", async () => {
    const { agent, open, call } = start({ connectWaitMs: 0 })
    const [careful, hasty] = [session("careful"), session("hasty")]
    for (const s of [careful, hasty]) {
      assert.match(
        await open(s),
        /Tools named a__\*: A had not connected .* Before you use one of these tools, call relay__status/
      )
    }
    assert.equal(
      (await call(careful, "relay__status")).length,
      1,
      "nothing to give while the agent is away"
    )
    void agent.up()
    await until(() => agent.initialized > 0, "the agent to connect")
    await wait(20)

    const [status, given] = await call(careful, "relay__status")
    assert.match(status ?? "", /^A \(a__\*\): connected/)
    assert.match(given ?? "", ADDED)
    assert.deepEqual(await call(careful), ["{}"])

    const [first, added] = await call(hasty)
    assert.equal(first, "{}", "the tool's own answer stays first")
    assert.match(added ?? "", ADDED)
    assert.deepEqual(await call(hasty), ["{}"])
    assert.equal(agent.ran, 3, "each call ran once")
  })

  it("come with a call that was held for the agent and answered before it introduced itself", async () => {
    const { agent, open, call } = start({ listWaitMs: 300 })
    agent.slowToIntroduce = true
    const s = session("s")
    await open(s)
    const calling = call(s)
    void agent.up()
    assert.match((await calling)[1] ?? "", ADDED)
    assert.equal(agent.ran, 1)
  })

  it("are given again only when they change, however often the agent comes and goes", async () => {
    const { agent, open, call } = start()
    void agent.up()
    const s = session("s")
    await open(s)
    await agent.again()
    await agent.again()
    assert.deepEqual(await call(s), ["{}"])
    for (const says of ["Second.", "Third."]) {
      agent.says = says
      await agent.again()
      assert.match(
        (await call(s))[1] ?? "",
        new RegExp(`Tools named a__\\*: ${says}$`)
      )
      assert.deepEqual(await call(s), ["{}"])
    }
    agent.says = undefined
    await agent.again()
    assert.deepEqual(await call(s), ["{}"])
  })

  it("wait for an answer that can carry them", async () => {
    const { g, agent, open, call } = start({ connectWaitMs: 0 })
    const s = session("s")
    await open(s)
    void agent.up()
    await until(() => agent.initialized > 0, "the agent to connect")
    const unknown = await g.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "a__off" },
      },
      ["a"],
      s
    )
    assert.ok(unknown && "error" in unknown)
    agent.result = { structuredContent: {} }
    assert.deepEqual(
      await g.handle(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "a__x" },
        },
        ["a"],
        s
      ),
      {
        jsonrpc: "2.0",
        id: 1,
        result: { structuredContent: {} },
      }
    )
    agent.result = { content: [], isError: true }
    assert.match((await call(s))[0] ?? "", ADDED)
  })

  it("never reach a session whose token does not cover the agent", async () => {
    const { agent, open, call } = start({ connectWaitMs: 0 })
    const s = session("s")
    const told = await open(s, ["b"])
    assert.match(told, /Bee had not connected/)
    assert.doesNotMatch(told, /a__/)
    void agent.up()
    await until(() => agent.initialized > 0, "the agent to connect")
    await wait(20)
    assert.doesNotMatch(
      (await call(s, "relay__status", ["b"])).join(),
      /a__|Read first/
    )
  })
})
