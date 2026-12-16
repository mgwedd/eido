import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  connectModelClient,
  readContextTokens,
  readModelId,
} from "../inference/client"
import { DEFAULT_SEED, defaultCandidate, parseCandidates } from "./config"
import {
  ROUTE_CLASSES,
  loadRouteCases,
  parseRouteThresholds,
  runRouteEval,
  thresholdBreaches,
} from "./route-eval"
import type {
  RouteEvalCase,
  RouteEvalReport,
  RouteThresholds,
} from "./route-eval"
import { startServer } from "./server"
import type { RunningServer } from "./server"
import type { EvalCandidate } from "./types"

// The Ask routing eval (issue #1294): every candidate routes every case in
// fixtures/eval/ask/route-cases.json, answers the chat-labelled ones, and the routing accuracy per
// class, the false-chat rate, the guard-hit rate and the out-of-registry capability claims are
// printed.
//
//   pnpm --filter @eido/core eval-route -- [--cases <file>] [--candidates <file>] [--out <dir>]
//
// The false-chat rate is held to the limit in thresholds.json (`askRoute.falseChatRate`): a
// candidate above it fails and the exit code is 1. It needs the owner's local llama-server
// candidates; it never runs in CI.

const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../.."
)
const DEFAULT_CASES = join(
  REPO_ROOT,
  "fixtures",
  "eval",
  "ask",
  "route-cases.json"
)
const THRESHOLDS_FILE = new URL("./thresholds.json", import.meta.url)
const MAX_REPLY_TOKENS = 1024

type Env = Readonly<Record<string, string | undefined>>

export interface RouteCliOptions {
  cases: string
  out: string
  candidates?: string
}

export function parseRouteCliOptions(
  argv: readonly string[],
  env: Env = process.env
): RouteCliOptions {
  const flags = new Map<string, string>()
  for (let i = argv[0] === "--" ? 1 : 0; i < argv.length; i++) {
    const arg = argv[i] ?? ""
    if (arg !== "--cases" && arg !== "--out" && arg !== "--candidates")
      throw new Error(`unknown argument ${arg}`)
    const value = argv[++i]
    if (value === undefined || value.startsWith("--"))
      throw new Error(`${arg} requires a value`)
    flags.set(arg, value)
  }
  const candidates = flags.get("--candidates") ?? env["EIDO_EVAL_CANDIDATES"]
  return {
    cases:
      flags.get("--cases") ?? env["EIDO_EVAL_ROUTE_CASES"] ?? DEFAULT_CASES,
    out: flags.get("--out") ?? env["EIDO_EVAL_OUT"] ?? ".eval-results",
    ...(candidates === undefined || candidates === "" ? {} : { candidates }),
  }
}

export type RouteCandidateResult =
  | {
      name: string
      status: "ran"
      modelId: string
      quantization?: string
      report: RouteEvalReport
      /** One line per limit the run is above; empty when it passed. */
      breaches: string[]
    }
  | { name: string; status: "failed"; error: string }

async function runCandidate(
  candidate: EvalCandidate,
  cases: RouteEvalCase[],
  thresholds: RouteThresholds,
  out: string
): Promise<RouteCandidateResult> {
  let server: RunningServer | undefined
  try {
    if (candidate.server !== undefined) {
      server = await startServer({
        baseUrl: candidate.baseUrl,
        command: candidate.server.command,
        logFile: join(out, `${candidate.name}.route.server.log`),
        ...(candidate.server.readyTimeoutSeconds === undefined
          ? {}
          : { readyTimeoutSeconds: candidate.server.readyTimeoutSeconds }),
      })
    }
    const [modelId, contextTokens] = await Promise.all([
      readModelId(candidate.baseUrl),
      readContextTokens(candidate.baseUrl),
    ])
    const client = await connectModelClient({
      baseUrl: candidate.baseUrl,
      contextTokens,
      maxReplyTokens: MAX_REPLY_TOKENS,
      ...(candidate.chatTemplateKwargs === undefined
        ? {}
        : { chatTemplateKwargs: candidate.chatTemplateKwargs }),
    })
    const report = await runRouteEval({ cases, client, seed: DEFAULT_SEED })
    return {
      name: candidate.name,
      status: "ran",
      modelId,
      ...(candidate.quantization === undefined
        ? {}
        : { quantization: candidate.quantization }),
      report,
      breaches: thresholdBreaches(report.scores, thresholds),
    }
  } catch (error) {
    return {
      name: candidate.name,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    await server?.stop()
  }
}

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`

/** One row per candidate, the breaches, then the ids of the cases to read. */
export function formatRouteTable(
  results: readonly RouteCandidateResult[]
): string {
  const lines = [
    `Candidate | Accuracy | ${ROUTE_CLASSES.map((c) => `${c} accuracy`).join(" | ")} | False chat (raw) | Unparsed | Chat guard hits | Chat outside-registry claims`,
  ]
  for (const result of results) {
    if (result.status === "failed") {
      lines.push(`${result.name} | could not run: ${result.error}`)
      continue
    }
    const { scores, chat } = result.report
    lines.push(
      [
        result.name,
        percent(scores.accuracy),
        ...ROUTE_CLASSES.map((c) => percent(scores.perClass[c].accuracy)),
        `${percent(scores.falseChatRate)} (${percent(scores.rawFalseChatRate)})`,
        percent(scores.unparsedRate),
        percent(chat.guardHitRate),
        percent(chat.outsideClaimRate),
      ].join(" | ")
    )
  }
  for (const result of results) {
    if (result.status !== "ran") continue
    for (const breach of result.breaches)
      lines.push(`${result.name}: FAIL ${breach}`)
    const wrong = result.report.cases.filter((c) => !c.correct)
    if (wrong.length > 0)
      lines.push(
        `${result.name}: misrouted: ${wrong.map((c) => `${c.id} (${c.expected} -> ${c.final})`).join(", ")}`
      )
    const flagged = result.report.cases.filter(
      (c) =>
        c.chat !== undefined &&
        (c.chat.guardHit || c.chat.outsideClaims.length > 0)
    )
    if (flagged.length > 0)
      lines.push(
        `${result.name}: chat replies to read: ${flagged.map((c) => c.id).join(", ")}`
      )
  }
  return `${lines.join("\n")}\n`
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Env = process.env,
  thresholdsFile: URL = THRESHOLDS_FILE
): Promise<RouteCandidateResult[]> {
  const options = parseRouteCliOptions(argv, env)
  const thresholds = parseRouteThresholds(
    JSON.parse(await readFile(thresholdsFile, "utf8"))
  )
  const candidates =
    options.candidates === undefined
      ? [defaultCandidate(env)]
      : parseCandidates(
          JSON.parse(await readFile(resolve(options.candidates), "utf8")),
          options.candidates
        )
  const cases = loadRouteCases(resolve(options.cases))
  const out = resolve(options.out)
  await mkdir(out, { recursive: true })
  const results: RouteCandidateResult[] = []
  for (const candidate of candidates)
    results.push(await runCandidate(candidate, cases, thresholds, out))
  await writeFile(
    join(out, "route-results.json"),
    `${JSON.stringify({ seed: DEFAULT_SEED, temperature: 0, thresholds, candidates: results }, null, 2)}\n`
  )
  process.stdout.write(formatRouteTable(results))
  if (
    results.some(
      (r) =>
        r.status === "failed" || (r.status === "ran" && r.breaches.length > 0)
    )
  )
    process.exitCode = 1
  return results
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
