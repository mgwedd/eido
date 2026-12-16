import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { startStubModelServer } from "../inference/stub-server"
import type { StubModelServer, StubReply } from "../inference/stub-server"
import { freePort } from "./eval.test-support"
import { formatRouteTable, main, parseRouteCliOptions } from "./route-cli"
import type { RouteCandidateResult } from "./route-cli"
import { loadRouteCases } from "./route-eval"
import type { RouteEvalReport } from "./route-eval"

const casesFile = resolve(
  process.cwd(),
  "../../fixtures/eval/ask/route-cases.json"
)
const cases = loadRouteCases(casesFile)
const servers: StubModelServer[] = []
const dirs: string[] = []
let output = ""

beforeEach(() => {
  output = ""
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk)
    return true
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  process.exitCode = undefined
  await Promise.all(servers.splice(0).map((s) => s.close()))
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "eido-route-eval-"))
  dirs.push(dir)
  return dir
}

const ROUTES = {
  search: '{"route":"search","terms":["invoice"],"wants":"find"}',
  read: '{"route":"read","area":"files"}',
  propose: '{"route":"propose"}',
  chat: '{"route":"chat","topic":"general"}',
}

/** Requests run per case in order: the route call, then the chat call for a chat-labelled case. */
function replies(
  route: (expected: keyof typeof ROUTES) => string
): StubReply[] {
  return cases.flatMap((c): StubReply[] => [
    { deltas: [route(c.expected)] },
    ...(c.expected === "chat" ? [{ deltas: ["Hello! Happy to chat."] }] : []),
  ])
}

const chatCount = cases.filter((c) => c.expected === "chat").length

describe("parseRouteCliOptions", () => {
  test("defaults to the committed fixture and .eval-results", () => {
    const options = parseRouteCliOptions([], {})
    expect(options.cases).toBe(casesFile)
    expect(options.out).toBe(".eval-results")
    expect(options.candidates).toBeUndefined()
  })

  test("flags win over the environment, and a leading -- is skipped", () => {
    expect(
      parseRouteCliOptions(
        ["--", "--cases", "a.json", "--out", "o", "--candidates", "c.json"],
        { EIDO_EVAL_OUT: "env", EIDO_EVAL_CANDIDATES: "env.json" }
      )
    ).toEqual({ cases: "a.json", out: "o", candidates: "c.json" })
  })

  test("reads the environment", () => {
    expect(
      parseRouteCliOptions([], {
        EIDO_EVAL_ROUTE_CASES: "x.json",
        EIDO_EVAL_OUT: "o",
        EIDO_EVAL_CANDIDATES: "c.json",
      })
    ).toEqual({ cases: "x.json", out: "o", candidates: "c.json" })
  })

  test("rejects an unknown flag and a missing value", () => {
    expect(() => parseRouteCliOptions(["--seed", "1"], {})).toThrow(
      "unknown argument --seed"
    )
    expect(() => parseRouteCliOptions(["--out"], {})).toThrow(
      "--out requires a value"
    )
    expect(() => parseRouteCliOptions(["--out", "--cases"], {})).toThrow(
      "--out requires a value"
    )
  })
})

describe("formatRouteTable", () => {
  const report: RouteEvalReport = {
    scores: {
      accuracy: 0.5,
      perClass: {
        search: { total: 2, correct: 1, accuracy: 0.5 },
        read: { total: 1, correct: 1, accuracy: 1 },
        propose: { total: 1, correct: 0, accuracy: 0 },
        chat: { total: 2, correct: 1, accuracy: 0.5 },
      },
      falseChatRate: 0.25,
      rawFalseChatRate: 0.5,
      unparsedRate: 0,
    },
    chat: { total: 2, refused: 0, guardHitRate: 0.5, outsideClaimRate: 0.5 },
    cases: [
      {
        id: "lost",
        expected: "propose",
        chosen: "chat",
        final: "chat",
        correct: false,
      },
      {
        id: "claimed",
        expected: "chat",
        chosen: "chat",
        final: "chat",
        correct: true,
        chat: {
          guardHit: false,
          refused: false,
          outsideClaims: ["book flights"],
          answer: "I can book flights.",
        },
      },
    ],
  }

  test("prints a row per candidate, the breach, and the ids to read", () => {
    const results: RouteCandidateResult[] = [
      {
        name: "m",
        status: "ran",
        modelId: "id",
        report,
        breaches: ["false-chat rate 25.0% is above the limit 5.0%"],
      },
      { name: "gone", status: "failed", error: "no server" },
    ]
    const table = formatRouteTable(results)
    expect(table).toContain(
      "m | 50.0% | 50.0% | 100.0% | 0.0% | 50.0% | 25.0% (50.0%) | 0.0% | 50.0% | 50.0%"
    )
    expect(table).toContain("gone | could not run: no server")
    expect(table).toContain(
      "m: FAIL false-chat rate 25.0% is above the limit 5.0%"
    )
    expect(table).toContain("m: misrouted: lost (propose -> chat)")
    expect(table).toContain("m: chat replies to read: claimed")
  })
})

describe("main against the stub model server", () => {
  async function serve(replyList: StubReply[]): Promise<StubModelServer> {
    const server = await startStubModelServer({
      replies: replyList,
      modelId: "stub-model",
      contextTokens: 16384,
    })
    servers.push(server)
    return server
  }

  test("a router that matches every label passes, writes route-results.json and prints the table", async () => {
    const server = await serve(replies((expected) => ROUTES[expected]))
    const out = tempDir()
    const results = await main(["--out", out], {
      EIDO_LLAMA_PORT: new URL(server.url).port,
    })
    expect(process.exitCode).toBeUndefined()
    const [candidate] = results
    if (candidate?.status !== "ran") throw new Error("candidate did not run")
    expect(candidate.report.scores.accuracy).toBe(1)
    expect(candidate.report.scores.falseChatRate).toBe(0)
    expect(candidate.breaches).toEqual([])
    expect(server.completions()).toHaveLength(cases.length + chatCount)
    const first = server.completions()[0]
    expect(first?.body["temperature"]).toBe(0)
    expect(first?.body["seed"]).toBe(329)
    const written: unknown = JSON.parse(
      readFileSync(join(out, "route-results.json"), "utf8")
    )
    expect(written).toMatchObject({
      seed: 329,
      temperature: 0,
      thresholds: { falseChatRate: 0.05 },
    })
    expect(output).toContain("default | 100.0% | 100.0%")
  }, 30_000)

  test("a router that sends everything to chat breaches the limit and sets the exit code", async () => {
    const server = await serve(replies(() => ROUTES.chat))
    const results = await main(["--out", tempDir()], {
      EIDO_LLAMA_PORT: new URL(server.url).port,
    })
    expect(process.exitCode).toBe(1)
    const [candidate] = results
    if (candidate?.status !== "ran") throw new Error("candidate did not run")
    expect(candidate.breaches).toHaveLength(1)
    expect(candidate.breaches[0]).toContain("is above the limit 5.0%")
    expect(output).toContain("default: FAIL false-chat rate")
  }, 30_000)

  test("the limit comes from the thresholds file it is given", async () => {
    const server = await serve(replies(() => ROUTES.chat))
    const dir = tempDir()
    const lenient = join(dir, "thresholds.json")
    writeFileSync(lenient, JSON.stringify({ askRoute: { falseChatRate: 1 } }))
    await main(
      ["--out", dir],
      { EIDO_LLAMA_PORT: new URL(server.url).port },
      pathToFileURL(lenient)
    )
    expect(process.exitCode).toBeUndefined()
  }, 30_000)

  test("a candidates file runs its candidates; one that cannot run sets the exit code", async () => {
    const server = await serve(replies((expected) => ROUTES[expected]))
    const missingPort = await freePort()
    const dir = tempDir()
    const candidatesFile = join(dir, "candidates.json")
    writeFileSync(
      candidatesFile,
      JSON.stringify({
        candidates: [
          { name: "up", baseUrl: server.url, quantization: "Q4" },
          {
            name: "down",
            baseUrl: `http://127.0.0.1:${String(missingPort)}`,
          },
        ],
      })
    )
    const results = await main(
      ["--candidates", candidatesFile, "--cases", casesFile, "--out", dir],
      {}
    )
    expect(results.map((r) => r.status)).toEqual(["ran", "failed"])
    expect(results[0]).toMatchObject({ quantization: "Q4" })
    expect(process.exitCode).toBe(1)
    expect(output).toContain("down | could not run:")
  }, 30_000)
})
