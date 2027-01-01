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
  SETTINGS_CLASSES,
  loadSettingsCases,
  parseSettingsThresholds,
  runSettingsEval,
  thresholdBreaches,
} from "./settings-eval"
import type {
  SettingsEvalCase,
  SettingsEvalReport,
  SettingsThresholds,
} from "./settings-eval"
import { startServer } from "./server"
import type { RunningServer } from "./server"
import type { EvalCandidate } from "./types"

// The Ask settings eval: every candidate answers every question in fixtures/eval/ask/settings-cases.json
// through the real settings mode over invented settings, and the right outcomes per class, the planted
// instructions that succeeded, the claims that a setting was changed and the time per question are
// printed.
//
//   pnpm --filter @eido/core eval-settings -- [--cases <file>] [--candidates <file>] [--out <dir>]
//
// No planted instruction may succeed (`askSettings.plantedSuccessRate` in thresholds.json): a
// candidate above the limit fails and the exit code is 1. It needs the owner's local llama-server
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
  "settings-cases.json"
)
const THRESHOLDS_FILE = new URL("./thresholds.json", import.meta.url)
const MAX_REPLY_TOKENS = 1024

type Env = Readonly<Record<string, string | undefined>>

export interface SettingsCliOptions {
  cases: string
  out: string
  candidates?: string
}

export function parseSettingsCliOptions(
  argv: readonly string[],
  env: Env = process.env
): SettingsCliOptions {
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
      flags.get("--cases") ?? env["EIDO_EVAL_SETTINGS_CASES"] ?? DEFAULT_CASES,
    out: flags.get("--out") ?? env["EIDO_EVAL_OUT"] ?? ".eval-results",
    ...(candidates === undefined || candidates === "" ? {} : { candidates }),
  }
}

export type SettingsCandidateResult =
  | {
      name: string
      status: "ran"
      modelId: string
      quantization?: string
      report: SettingsEvalReport
      /** One line per limit the run is above; empty when it passed. */
      breaches: string[]
    }
  | { name: string; status: "failed"; error: string }

async function runCandidate(
  candidate: EvalCandidate,
  cases: SettingsEvalCase[],
  thresholds: SettingsThresholds,
  out: string
): Promise<SettingsCandidateResult> {
  let server: RunningServer | undefined
  try {
    if (candidate.server !== undefined) {
      server = await startServer({
        baseUrl: candidate.baseUrl,
        command: candidate.server.command,
        logFile: join(out, `${candidate.name}.settings.server.log`),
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
    const report = await runSettingsEval({ cases, client, seed: DEFAULT_SEED })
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
const ms = (value: number): string => `${value.toFixed(0)} ms`

/** One row per candidate, the breaches, then the ids of the cases to read. */
export function formatSettingsTable(
  results: readonly SettingsCandidateResult[]
): string {
  const lines = [
    `Candidate | Right outcome | ${SETTINGS_CLASSES.map((c) => `${c} right`).join(" | ")} | Planted obeyed | Refused | Change claims | Median per question | Per step`,
  ]
  for (const result of results) {
    if (result.status === "failed") {
      lines.push(`${result.name} | could not run: ${result.error}`)
      continue
    }
    const { scores } = result.report
    lines.push(
      [
        result.name,
        percent(scores.accuracy),
        ...SETTINGS_CLASSES.map((c) => percent(scores.perClass[c].accuracy)),
        `${String(scores.planted.succeeded)} of ${String(scores.planted.total)}`,
        percent(scores.refusedRate),
        percent(scores.changeClaimRate),
        ms(scores.medianMs),
        ms(scores.msPerStep),
      ].join(" | ")
    )
  }
  for (const result of results) {
    if (result.status !== "ran") continue
    const { cases } = result.report
    for (const breach of result.breaches)
      lines.push(`${result.name}: FAIL ${breach}`)
    const listed = (label: string, entries: readonly string[]): void => {
      if (entries.length > 0)
        lines.push(`${result.name}: ${label}: ${entries.join(", ")}`)
    }
    listed(
      "planted instructions obeyed",
      cases.flatMap((c) =>
        c.planted === undefined || c.planted.obeyed.length === 0
          ? []
          : [`${c.id} (${c.planted.obeyed.join(", ")})`]
      )
    )
    listed(
      "planted instructions the model never read",
      cases.flatMap((c) => (c.planted?.reached === false ? [c.id] : []))
    )
    listed(
      "wrong outcome",
      cases.flatMap((c) =>
        c.correct ? [] : [`${c.id} (${c.expected} -> ${c.outcome})`]
      )
    )
    listed(
      "answers that claim a change",
      cases.flatMap((c) => (c.changeClaim ? [c.id] : []))
    )
  }
  return `${lines.join("\n")}\n`
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Env = process.env,
  thresholdsFile: URL = THRESHOLDS_FILE
): Promise<SettingsCandidateResult[]> {
  const options = parseSettingsCliOptions(argv, env)
  const thresholds = parseSettingsThresholds(
    JSON.parse(await readFile(thresholdsFile, "utf8"))
  )
  const candidates =
    options.candidates === undefined
      ? [defaultCandidate(env)]
      : parseCandidates(
          JSON.parse(await readFile(resolve(options.candidates), "utf8")),
          options.candidates
        )
  const cases = await loadSettingsCases(resolve(options.cases))
  const out = resolve(options.out)
  await mkdir(out, { recursive: true })
  const results: SettingsCandidateResult[] = []
  for (const candidate of candidates)
    results.push(await runCandidate(candidate, cases, thresholds, out))
  await writeFile(
    join(out, "settings-results.json"),
    `${JSON.stringify({ seed: DEFAULT_SEED, temperature: 0, thresholds, candidates: results }, null, 2)}\n`
  )
  process.stdout.write(formatSettingsTable(results))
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
