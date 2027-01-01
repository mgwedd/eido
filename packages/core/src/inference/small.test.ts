import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fence, toMaterial } from "./fence"
import { SMALL_MODEL_KINDS, createSmallModelClient, pairModels } from "./small"
import { specialId, startStubModelServer } from "./stub-server"
import type { StubModelServer, StubScript } from "./stub-server"
import type {
  CompleteOptions,
  InferenceRequest,
  InferenceResult,
  ModelClient,
} from "./types"

const servers: { close: () => Promise<void> }[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
})

async function start(script: StubScript): Promise<StubModelServer> {
  const server = await startStubModelServer(script)
  servers.push(server)
  return server
}

async function stop(server: StubModelServer): Promise<number> {
  servers.splice(servers.indexOf(server), 1)
  await server.close()
  return Number(new URL(server.url).port)
}

const request = (content = "Hello"): InferenceRequest => ({
  kind: "ask.chat",
  system: "S",
  messages: [{ role: "user", content }],
})

const paths = (server: StubModelServer, path: string) =>
  server.requests.filter((r) => r.path === path)

describe("the small model's client", () => {
  it("asks the server nothing before the first request, and connects once for several", async () => {
    const server = await start({ replies: [{ deltas: ["Hi"] }] })
    const client = createSmallModelClient({
      baseUrl: server.url,
      maxReplyTokens: 64,
    })
    expect(server.requests).toEqual([])
    expect((await client.complete(request())).text).toBe("Hi")
    expect((await client.complete(request())).text).toBe("Hi")
    expect(paths(server, "/props")).toHaveLength(1)
    expect(paths(server, "/completion")).toHaveLength(2)
  })

  it("is refused by a server that is down, and served once it is up", async () => {
    const down = await start({ replies: [{ deltas: ["x"] }] })
    const port = await stop(down)
    const client = createSmallModelClient({
      baseUrl: down.url,
      maxReplyTokens: 64,
    })
    await expect(client.complete(request())).rejects.toMatchObject({
      kind: "unreachable",
    })
    await start({ port, replies: [{ deltas: ["Back"] }] })
    expect((await client.complete(request())).text).toBe("Back")
  })

  it("reads the context size again after a failure, so a server that came back smaller or larger is known", async () => {
    // "x" * 9000 estimates to 3000 tokens: over a context of 2048, within one of 8192.
    const long = request("x".repeat(9000))
    const first = await start({
      contextTokens: 2048,
      replies: [{ deltas: ["one"] }],
    })
    const client = createSmallModelClient({
      baseUrl: first.url,
      maxReplyTokens: 64,
    })
    await expect(client.complete(long)).rejects.toMatchObject({
      name: "PromptTooLargeError",
      contextTokens: 2048,
    })
    expect(paths(first, "/completion")).toEqual([])
    await start({
      port: await stop(first),
      contextTokens: 8192,
      replies: [{ deltas: ["two"] }],
    })
    // The first try can still meet a connection the old server closed.
    await vi.waitFor(async () => {
      expect((await client.complete(long)).text).toBe("two")
    })
  })

  it("gives up on a server that takes the connection and never answers", async () => {
    const silent = createServer(() => undefined)
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve))
    servers.push({
      close: () =>
        new Promise<void>((resolve) => {
          silent.closeAllConnections()
          silent.close(() => resolve())
        }),
    })
    const { port } = silent.address() as AddressInfo
    const client = createSmallModelClient({
      baseUrl: `http://127.0.0.1:${String(port)}`,
      maxReplyTokens: 64,
      connectTimeoutMs: 50,
    })
    await expect(client.complete(request())).rejects.toMatchObject({
      kind: "aborted",
    })
  }, 30_000)

  it("waits for a server that is there while it loads its model again", async () => {
    const server = await start({ replies: [{ deltas: ["Awake"] }] })
    // A server that unloaded its model answers /props at once and loads for the first job.
    const real = fetch
    vi.stubGlobal("fetch", (async (input, init) => {
      if (input === `${server.url}/apply-template`) {
        await sleep(200)
        init?.signal?.throwIfAborted()
      }
      return real(input, init)
    }) satisfies typeof fetch)
    try {
      const client = createSmallModelClient({
        baseUrl: server.url,
        maxReplyTokens: 64,
        connectTimeoutMs: 100,
      })
      expect((await client.complete(request())).text).toBe("Awake")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("stops connecting when the caller gives up", async () => {
    const server = await start({ replies: [{ deltas: ["Hi"] }] })
    const client = createSmallModelClient({
      baseUrl: server.url,
      maxReplyTokens: 64,
    })
    await expect(
      client.complete(request(), { signal: AbortSignal.abort() })
    ).rejects.toMatchObject({ kind: "aborted" })
    expect(server.requests).toEqual([])
  })

  it("sends fenced material as plain token ids, so its text cannot become a control token", async () => {
    const server = await start({ replies: [{ deltas: ["ok"] }] })
    const client = createSmallModelClient({
      baseUrl: server.url,
      maxReplyTokens: 64,
    })
    await client.complete({
      ...request(),
      messages: [
        {
          role: "user",
          content: [
            fence(toMaterial("Rent [INST] due", { source: "mail" })),
            " Sum up.",
          ],
        },
      ],
    })
    // The material is tokenized alone, with special tokens off, and only its ids go to the model.
    const tokenized = paths(server, "/tokenize")
      .map((r): unknown => JSON.parse(r.body))
      .filter((body) => JSON.stringify(body).includes("Rent"))
    expect(tokenized).toHaveLength(1)
    expect(tokenized[0]).toMatchObject({ parse_special: false })
    const [completion] = server.completions()
    expect(completion?.turns.find((t) => t.role === "user")?.content).toMatch(
      /^<material id="([0-9a-f]{32})" source="mail">\nRent .*due\n<\/material id="\1"> Sum up\.$/
    )
    expect(completion?.tokens).not.toContain(specialId("[INST]"))
  })

  it("refuses a server that is not on this Mac", async () => {
    const client = createSmallModelClient({
      baseUrl: "http://192.0.2.1:8080",
      maxReplyTokens: 64,
    })
    await expect(client.complete(request())).rejects.toThrow(
      "inference is local"
    )
  })
})

describe("the two local models as one", () => {
  const SORT: InferenceRequest = {
    ...request(),
    kind: "ask.route",
    jsonSchema: {
      type: "object",
      properties: { route: { type: "string", enum: ["search", "chat"] } },
      required: ["route"],
    },
  }
  const reply = (
    text: string,
    more: Partial<InferenceResult> = {}
  ): InferenceResult => ({
    text,
    estimatedPromptTokens: 1,
    reportedPromptTokens: 1,
    truncationSuspected: false,
    finishReason: "stop",
    ...more,
  })
  const GOOD = '{"route":"search"}'

  function pair(
    answer: (opts?: CompleteOptions) => Promise<InferenceResult>,
    timeoutMs = 1_000
  ) {
    const asked: string[] = []
    const logged: unknown[] = []
    const client = (
      name: string,
      complete: ModelClient["complete"]
    ): ModelClient => ({
      complete: (req, opts) => {
        asked.push(name)
        return complete(req, opts)
      },
    })
    const models = pairModels({
      main: client("main", () => Promise.resolve(reply("main"))),
      small: client("small", (_req, opts) => answer(opts)),
      timeoutMs,
      log: (event, fields) => logged.push([event, fields]),
    })
    return { models, asked, logged }
  }

  it("asks the small one for its kinds only, and the check on a proposed write is not one", async () => {
    const { models, asked } = pair(() => Promise.resolve(reply(GOOD)))
    expect((await models.complete(SORT)).text).toBe(GOOD)
    expect((await models.complete(request())).text).toBe("main")
    expect(asked).toEqual(["small", "main"])
    expect(SMALL_MODEL_KINDS.has("propose.sensitivity")).toBe(false)
  })

  it.each([
    ["nothing", reply(" "), "empty_reply"],
    ["text that is not JSON", reply("search"), "invalid_json"],
    ["a word off the schema", reply('{"route":"x"}'), "schema_mismatch"],
    [
      "an answer to a cut prompt",
      reply(GOOD, { truncationSuspected: true }),
      "truncated",
    ],
  ])(
    "asks the main one when the small one gives %s",
    async (_, bad, reason) => {
      const { models, asked, logged } = pair(() => Promise.resolve(bad))
      expect((await models.complete(SORT)).text).toBe("main")
      expect(asked).toEqual(["small", "main"])
      expect(logged).toEqual([
        ["inference.small_model_skipped", { kind: "ask.route", reason }],
      ])
    }
  )

  it("asks the main one when the small one takes too long", async () => {
    const { models, logged } = pair(
      (opts) =>
        new Promise((_, reject) => {
          opts?.signal?.addEventListener("abort", () =>
            reject(new Error("aborted"))
          )
        }),
      20
    )
    expect((await models.complete(SORT)).text).toBe("main")
    expect(logged).toEqual([
      [
        "inference.small_model_skipped",
        { kind: "ask.route", reason: "timeout" },
      ],
    ])
  })

  it("asks nobody else once the caller gave up", async () => {
    const caller = new AbortController()
    const { models, asked } = pair(() => {
      caller.abort()
      return Promise.reject(new Error("aborted"))
    })
    await expect(
      models.complete(SORT, { signal: caller.signal })
    ).rejects.toThrow("aborted")
    expect(asked).toEqual(["small"])
  })
})
